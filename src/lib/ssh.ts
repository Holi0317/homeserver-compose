import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import * as z from "zod";
import {
  Client,
  type ClientChannel,
  type ConnectConfig,
  type SFTPWrapper,
} from "ssh2";

/**
 * Transport primitives beneath every resource kind. Remote operations share
 * SSH2 connections, pin the Tailscale SSH host key, and must run inside
 * `ctx.run(...)` so Restate journals each invocation and result. Never return
 * secret values from a run step.
 */

const ATHENA_FINGERPRINT = "SHA256:ycIwSMdjfAyd5LMzT04RdcXiyz07aWHso7KUDN2jI8g";

export const TRANSPORTS = Object.freeze({
  athena: Object.freeze({
    kind: "tailscale",
    host: "sg-athena.tail351aa.ts.net",
    port: 22,
    user: "hollis.wu",
    hostKeyFingerprint: ATHENA_FINGERPRINT,
  }),
});

export type TransportName = keyof typeof TRANSPORTS;

export const TransportNameSchema = z.custom<TransportName>(
  (value): value is TransportName =>
    typeof value === "string" && Object.hasOwn(TRANSPORTS, value),
  "Unknown SSH transport",
);
type Transport = (typeof TRANSPORTS)[TransportName];

export function transportFor(name: string): Transport {
  if (!Object.hasOwn(TRANSPORTS, name)) {
    throw new Error(`Unknown SSH transport: ${name}`);
  }
  return TRANSPORTS[name as TransportName];
}

export function shlexQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

interface Exit {
  code?: number;
  signal?: string;
  killed?: boolean;
}

function exitFromError(
  error: Error,
  resolve: (result: RemoteRunResult) => void,
  reject: (error: Error) => void,
  stdout: string,
  stderr: string,
): void {
  const exit = error as Exit;
  if (exit.code !== undefined && exit.code !== null) {
    resolve({ stdout, stderr, exitCode: exit.code });
    return;
  }
  if (exit.signal !== undefined) {
    // Timeout or killed connection: retriable, not terminal.
    resolve({ stdout, stderr, exitCode: null });
    return;
  }
  reject(error);
}

export interface RemoteRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface ShellSpec {
  /** POSIX shell executable invoked with `-c`; defaults to pinned `/bin/sh`. */
  binary?: string;
  /** Environment variables set for the command. */
  env?: Readonly<Record<string, string>>;
  /** Working directory for the command. */
  cwd?: string;
  /** Octal process mask, e.g. `027`. */
  umask?: string;
}

interface ExecOptions {
  ssh?: TransportName;
  sudo?: boolean;
  timeoutSec?: number;
  shell?: ShellSpec;
}

export class ExecFailure extends Error {
  public readonly result: RemoteRunResult;

  public constructor(message: string, result: RemoteRunResult) {
    super(message);
    this.name = "ExecFailure";
    this.result = result;
  }
}

function assertOk(
  command: string,
  result: RemoteRunResult,
  okExitCodes?: number[] | "any",
): void {
  if (result.exitCode === null) {
    throw new Error(`exec did not complete (timeout/kill): ${command}`);
  }
  if (okExitCodes === "any") return;
  if (
    result.exitCode !== 0 &&
    !(okExitCodes ?? [0]).includes(result.exitCode)
  ) {
    throw new ExecFailure(
      `command failed (exit ${result.exitCode})\nstderr: ${result.stderr.trim()}`,
      result,
    );
  }
}

interface PooledConnection {
  client: Client;
  dead: boolean;
  ready: Promise<void>;
}

const connections = new Map<TransportName, PooledConnection>();

function hostFingerprint(key: Buffer): string {
  const digest = createHash("sha256").update(key).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
}

function connectionFor(name: TransportName): Promise<PooledConnection> {
  const cached = connections.get(name);
  if (cached !== undefined && !cached.dead) {
    return cached.ready.then(() => cached);
  }

  const transport = transportFor(name);
  const client = new Client();
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  let settled = false;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const connection: PooledConnection = { client, dead: false, ready };

  const invalidate = (error: Error): void => {
    if (connection.dead) return;
    connection.dead = true;
    if (connections.get(name) === connection) connections.delete(name);
    if (!settled) {
      settled = true;
      rejectReady(error);
    }
  };

  client.once("ready", () => {
    if (connection.dead) return;
    settled = true;
    resolveReady();
  });
  client.on("error", invalidate);
  client.once("close", () => invalidate(new Error("SSH connection closed")));

  const config: ConnectConfig = {
    host: transport.host,
    port: transport.port,
    username: transport.user,
    readyTimeout: 10_000,
    keepaliveInterval: 15_000,
    keepaliveCountMax: 3,
    algorithms: { serverHostKey: ["ssh-ed25519"] },
    hostVerifier: (key: Buffer) =>
      hostFingerprint(key) === transport.hostKeyFingerprint,
  };

  connections.set(name, connection);
  try {
    client.connect(config);
  } catch (error) {
    invalidate(error instanceof Error ? error : new Error(String(error)));
  }
  return ready.then(() => connection);
}

async function withConnection<T>(
  name: TransportName,
  operation: (connection: PooledConnection) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const connection = await connectionFor(name);
    try {
      return await operation(connection);
    } catch (error) {
      if (!connection.dead || attempt === 1) throw error;
    }
  }
  throw new Error("SSH operation exhausted its retry");
}

function asBuffer(data: Buffer | string): Buffer {
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

function executeOnConnection(
  connection: PooledConnection,
  command: string,
  timeoutSec: number,
  maxBuffer: number,
  localPrefix?: string,
): Promise<RemoteRunResult> {
  return new Promise((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const localStderr: Buffer[] = [];
    let outputBytes = 0;
    let channel: ClientChannel | undefined;
    let producer: ChildProcess | undefined;
    let channelClosed = false;
    let producerClosed = localPrefix === undefined;
    let exitCode: number | null = null;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const result = (code: number | null): RemoteRunResult => ({
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat([...localStderr, ...stderr]).toString("utf8"),
      exitCode: code,
    });

    const finish = (value: RemoteRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      producer?.kill("SIGTERM");
      channel?.close();
      reject(error);
    };

    const append = (target: Buffer[], data: Buffer | string): void => {
      if (settled) return;
      const chunk = asBuffer(data);
      outputBytes += chunk.length;
      if (outputBytes > maxBuffer) {
        fail(new Error(`SSH output exceeded ${maxBuffer} bytes`));
        return;
      }
      target.push(chunk);
    };

    const maybeFinish = (): void => {
      if (settled || !channelClosed || !producerClosed) return;
      if (connection.dead) {
        fail(new Error("SSH connection closed before the command completed"));
        return;
      }
      finish(result(exitCode));
    };

    if (timeoutSec > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        producer?.kill("SIGTERM");
        channel?.close();
        finish(result(null));
      }, timeoutSec * 1000);
    }

    connection.client.exec(command, (error, openedChannel) => {
      if (settled) {
        openedChannel?.close();
        return;
      }
      if (error !== undefined) {
        fail(error);
        return;
      }

      channel = openedChannel;
      channel.on("data", (data: Buffer | string) => append(stdout, data));
      channel.stderr.on("data", (data: Buffer | string) =>
        append(stderr, data),
      );
      channel.on("error", (error: Error) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          localPrefix !== undefined &&
          (code === "EPIPE" || code === "ERR_STREAM_DESTROYED")
        ) {
          return;
        }
        fail(error);
      });
      channel.stderr.on("error", fail);
      channel.on("exit" as string, (code: number | null, signal?: string) => {
        exitCode = signal === undefined ? code : null;
      });
      channel.once("close", () => {
        channelClosed = true;
        if (producer !== undefined && !producerClosed) {
          producer.kill("SIGTERM");
        }
        maybeFinish();
      });

      if (localPrefix !== undefined) {
        producer = spawn("sh", ["-c", localPrefix], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        producer.once("error", fail);
        producer.once("close", () => {
          producerClosed = true;
          maybeFinish();
        });
        producer.stdout?.on("error", fail);
        producer.stderr?.on("data", (data: Buffer | string) =>
          append(localStderr, data),
        );
        producer.stderr?.on("error", fail);
        producer.stdout?.pipe(channel);
      }
    });
  });
}

function shellInvocation(command: string, shell: ShellSpec = {}): string {
  const binary = shell.binary ?? "/bin/sh";
  if (binary.length === 0) {
    throw new TypeError("Shell binary must not be empty");
  }

  const environment = Object.entries(shell.env ?? {}).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  for (const [name] of environment) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new TypeError(`Invalid shell environment variable name: ${name}`);
    }
  }

  const setup: string[] = [];
  if (shell.cwd !== undefined) setup.push(`cd -- ${shlexQuote(shell.cwd)}`);
  if (environment.length > 0) {
    setup.push(
      `export ${environment
        .map(([name, value]) => `${name}=${shlexQuote(value)}`)
        .join(" ")}`,
    );
  }
  if (shell.umask !== undefined) {
    if (
      !/^[0-7]{1,4}$/.test(shell.umask) ||
      Number.parseInt(shell.umask, 8) > 0o777
    ) {
      throw new TypeError(
        "Shell umask must be an octal value from 0 through 0777",
      );
    }
    setup.push(`umask ${shell.umask}`);
  }

  const script =
    setup.length === 0
      ? command
      : command.length === 0
        ? setup.join(" && ")
        : `${setup.join(" && ")} && ${command}`;
  return `${shlexQuote(binary)} -c ${shlexQuote(script)}`;
}

/** Run one command through an explicit shell; sudo wraps the shell process. */
export async function exec(
  command: string,
  { ssh = "athena", sudo = false, timeoutSec = 300, shell }: ExecOptions = {},
): Promise<RemoteRunResult> {
  const invocation = shellInvocation(command, shell);
  const target = sudo ? `sudo -n ${invocation}` : invocation;
  return withConnection(ssh, (connection) =>
    executeOnConnection(connection, target, timeoutSec, 16 * 1024 * 1024),
  );
}

export async function checkedExec(
  command: string,
  options: ExecOptions & { okExitCodes?: number[] | "any" } = {},
): Promise<RemoteRunResult> {
  const { okExitCodes, ...rest } = options;
  const result = await exec(command, rest);
  assertOk(command, result, okExitCodes);
  return result;
}

/** Run one shell command locally on the laptop (op CLI, pipes into ssh). */
export async function execLocal(
  command: string,
  { timeoutSec = 300 }: { timeoutSec?: number } = {},
): Promise<RemoteRunResult> {
  const { promise, resolve, reject } = Promise.withResolvers<RemoteRunResult>();
  execFile(
    "sh",
    ["-c", command],
    { timeout: timeoutSec * 1000, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout, stderr) => {
      if (error === undefined || error === null) {
        resolve({ stdout, stderr, exitCode: 0 });
        return;
      }
      exitFromError(error, resolve, reject, stdout, stderr);
    },
  );
  return promise;
}

export async function checkedExecLocal(
  command: string,
  options: { okExitCodes?: number[] | "any"; timeoutSec?: number } = {},
): Promise<RemoteRunResult> {
  const { okExitCodes, ...rest } = options;
  const result = await execLocal(command, rest);
  assertOk(command, result, okExitCodes);
  return result;
}

/** Run a local shell prefix and pipe its stdout through a remote ShellSpec. */
export async function pipeIntoSsh(
  localPrefix: string,
  remoteCommand: string,
  {
    ssh = "athena",
    sudo = false,
    timeoutSec = 120,
    shell,
  }: {
    ssh?: TransportName;
    sudo?: boolean;
    timeoutSec?: number;
    shell?: ShellSpec;
  } = {},
): Promise<RemoteRunResult> {
  const invocation = shellInvocation(remoteCommand, shell);
  const target = sudo ? `sudo -n ${invocation}` : invocation;
  return withConnection(ssh, (connection) =>
    executeOnConnection(
      connection,
      target,
      timeoutSec,
      1024 * 1024,
      localPrefix,
    ),
  );
}

function writeSftpOnce(
  connection: PooledConnection,
  remotePath: string,
  content: Buffer,
  timeoutSec: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let sftp: SFTPWrapper | undefined;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sftp !== undefined) {
        // The ssh2 runtime exposes end(); its current DefinitelyTyped surface omits it.
        (sftp as SFTPWrapper & { end(): void }).end();
      }
      if (error !== undefined) reject(error);
      else resolve();
    };

    if (timeoutSec > 0) {
      timer = setTimeout(() => {
        finish(new Error(`SFTP write timed out after ${timeoutSec}s`));
      }, timeoutSec * 1000);
    }

    connection.client.sftp((error, session) => {
      if (settled) {
        if (session !== undefined) {
          (session as SFTPWrapper & { end(): void }).end();
        }
        return;
      }
      if (error !== undefined) {
        finish(error);
        return;
      }
      sftp = session;
      sftp.on("error", finish);
      sftp.writeFile(
        remotePath,
        content,
        { mode: 0o600, flag: "w" },
        (writeError) => finish(writeError ?? undefined),
      );
    });
  });
}

/** Write a UTF-8 file over SFTP, normally to a temporary remote staging path. */
export async function writeSftpFile(
  remotePath: string,
  content: string,
  {
    ssh = "athena",
    timeoutSec = 120,
  }: { ssh?: TransportName; timeoutSec?: number } = {},
): Promise<void> {
  const data = Buffer.from(content, "utf8");
  await withConnection(ssh, (connection) =>
    writeSftpOnce(connection, remotePath, data, timeoutSec),
  );
}
