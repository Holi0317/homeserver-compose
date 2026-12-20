import { createHash } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { pipeline, Transform } from "node:stream";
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
 *
 * The transport knows nothing about which hosts exist: a connection profile
 * names the target, and the `Ssh` model owns the profiles.
 */

/** Connection profile of one SSH target. */
export const SshProfileSchema = z.strictObject({
  /** Host name or address of the target. */
  host: z.string().min(1),
  /** TCP port of the SSH service. */
  port: z.number().int().min(1).max(65535).default(22),
  /** Remote user name. */
  user: z.string().min(1),
  /** Pinned host key fingerprint, `SHA256:<base64 of the sha256 digest>`. */
  hostKeyFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
  /**
   * Limit of the connection establishment, in seconds.
   *
   * The limit covers connecting, the key exchange, and the authentication.
   * A host behind Tailscale SSH authenticates interactively, so the window
   * has to be long enough to complete that authentication.
   */
  connectTimeoutSec: z.number().int().positive().default(30),
  /**
   * Whether remote commands on this target run through `sudo -n`.
   *
   * The profile holds the privilege of the connection, and it is the only
   * source of it: a command runs with the privilege of the connection, and
   * no command asks for more or for less.
   */
  sudo: z.boolean().default(false),
});

export type SshProfile = z.infer<typeof SshProfileSchema>;

/** Options of one remote command. */
export interface SshRunOptions {
  /** Wall-clock limit of the command, in seconds. */
  timeoutSec?: number;
  /** Shell the command runs in. */
  shell?: ShellSpec;
}

function shlexQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export type RemoteCommand = string[] | { script: string };
export type LocalProducer =
  { argv: string[]; stripNewlines?: boolean } | { text: string };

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

export class ExecFailure extends Error {
  public readonly result: RemoteRunResult;

  public constructor(message: string, result: RemoteRunResult) {
    super(message);
    this.name = "ExecFailure";
    this.result = result;
  }
}

/**
 * Assert that a command succeeded.
 *
 * A non-zero exit is a failure unless the caller allows it explicitly.
 */
export function assertOk(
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

/** Pooled connections, one per target, keyed by user, host and port. */
const connections = new Map<string, PooledConnection>();

function poolKey(profile: SshProfile): string {
  return `${profile.user}@${profile.host}:${profile.port}`;
}

function hostFingerprint(key: Buffer): string {
  const digest = createHash("sha256").update(key).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
}

/**
 * Describe a failed connection attempt.
 *
 * A connection that times out usually means the host authenticates
 * interactively and nobody answered, so the message names that case.
 */
function connectionError(profile: SshProfile, error: Error): Error {
  const target = `${profile.user}@${profile.host}:${profile.port}`;
  const timedOut =
    ("level" in error && error.level === "client-timeout") ||
    error.message.includes("Timed out while waiting for handshake");
  if (timedOut) {
    return new Error(
      `SSH connection to ${target} did not complete within ${profile.connectTimeoutSec}s; the host may require interactive authentication`,
      { cause: error },
    );
  }
  return new Error(`SSH connection to ${target} failed: ${error.message}`, {
    cause: error,
  });
}

function connectionFor(profile: SshProfile): Promise<PooledConnection> {
  const name = poolKey(profile);
  const cached = connections.get(name);
  if (cached !== undefined && !cached.dead) {
    return cached.ready.then(() => cached);
  }

  const client = new Client();
  const {
    promise: ready,
    resolve: resolveReady,
    reject: rejectReady,
  } = Promise.withResolvers<void>();
  let settled = false;
  const connection: PooledConnection = { client, dead: false, ready };

  const invalidate = (error: Error): void => {
    if (connection.dead) return;
    connection.dead = true;
    if (connections.get(name) === connection) connections.delete(name);
    if (!settled) {
      settled = true;
      rejectReady(connectionError(profile, error));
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
    host: profile.host,
    port: profile.port,
    username: profile.user,
    // Covers connecting, the key exchange, and the authentication.
    readyTimeout: profile.connectTimeoutSec * 1000,
    keepaliveInterval: 15_000,
    keepaliveCountMax: 3,
    algorithms: { serverHostKey: ["ssh-ed25519"] },
    hostVerifier: (key: Buffer) =>
      hostFingerprint(key) === profile.hostKeyFingerprint,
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
  profile: SshProfile,
  operation: (connection: PooledConnection) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const connection = await connectionFor(profile);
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
  localPrefix?: LocalProducer,
): Promise<RemoteRunResult> {
  const { promise, resolve, reject } = Promise.withResolvers<RemoteRunResult>();
  run().then(resolve, reject);
  return promise;

  async function run(): Promise<RemoteRunResult> {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const localStderr: Buffer[] = [];
    let outputBytes = 0;
    let exitCode: number | null = null;
    let producer: ChildProcess | undefined;
    let channel: ClientChannel | undefined;
    let timer: NodeJS.Timeout | undefined;
    let settled = false;

    const result = (): RemoteRunResult => ({
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat([...localStderr, ...stderr]).toString("utf8"),
      exitCode,
    });

    /** The first outcome settles the run; later ones are no-ops. */
    const complete = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outcome();
    };

    const fail = (error: Error): void =>
      complete(() => {
        producer?.kill("SIGTERM");
        channel?.close();
        reject(error);
      });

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

    if (timeoutSec > 0) {
      timer = setTimeout(() => {
        complete(() => {
          producer?.kill("SIGTERM");
          channel?.close();
          resolve({ ...result(), exitCode: null });
        });
      }, timeoutSec * 1000);
    }

    try {
      const openedChannel = Promise.withResolvers<ClientChannel>();
      connection.client.exec(command, (error, opened) => {
        if (error !== undefined) openedChannel.reject(error);
        else openedChannel.resolve(opened);
      });
      channel = await openedChannel.promise;
      const ch = channel;
      if (settled) {
        // A timeout settled the run while the channel was opening.
        ch.close();
        return result();
      }

      ch.on("data", (data: Buffer | string) => append(stdout, data));
      ch.stderr.on("data", (data: Buffer | string) => append(stderr, data));
      ch.on("error", (error: Error) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (
          localPrefix !== undefined &&
          (code === "EPIPE" || code === "ERR_STREAM_DESTROYED")
        ) {
          return;
        }
        fail(error);
      });
      ch.stderr.on("error", fail);
      ch.on("exit" as string, (code: number | null, signal?: string) => {
        exitCode = signal === undefined ? code : null;
      });

      let producerDone: Promise<void> | undefined;
      if (localPrefix === undefined) {
        ch.end();
      } else if ("text" in localPrefix) {
        ch.end(localPrefix.text);
      } else {
        const [binary, ...args] = localPrefix.argv;
        const child = spawn(binary, args, {
          stdio: ["ignore", "pipe", "pipe"],
        });
        producer = child;
        child.once("error", fail);
        child.stderr?.on("data", (data: Buffer | string) =>
          append(localStderr, data),
        );
        child.stderr?.on("error", fail);
        const producerClosed = Promise.withResolvers<void>();
        child.once("close", (code, signal) => {
          if (code !== 0 || signal !== null) {
            fail(
              new Error(
                `Local producer failed (exit ${code}, signal ${signal})`,
              ),
            );
          }
          producerClosed.resolve();
        });
        producerDone = producerClosed.promise;
        const source = child.stdout;
        if (source !== null) {
          const filter = localPrefix.stripNewlines
            ? new Transform({
                transform(chunk: Buffer, _encoding, callback) {
                  callback(
                    null,
                    Buffer.from(
                      chunk.filter((byte) => byte !== 10 && byte !== 13),
                    ),
                  );
                },
              })
            : undefined;
          pipeline(
            filter === undefined ? source : source.pipe(filter),
            ch,
            (error) => {
              // A closed channel stops the pipe; the producer's close event
              // reports that case as a failure.
              if (error === null || error === undefined) return;
              const code = (error as NodeJS.ErrnoException).code;
              if (
                code === "ERR_STREAM_PREMATURE_CLOSE" ||
                code === "EPIPE" ||
                code === "ERR_STREAM_DESTROYED"
              ) {
                return;
              }
              fail(error);
            },
          );
        }
      }

      const closed = Promise.withResolvers<void>();
      ch.once("close" as string, (code: number | null, signal?: string) => {
        // ssh2 replays the exit status with the close event: a host that
        // answers within the same packet batch as the channel open delivers
        // it before the exit listener above attached, so adopt it then.
        if (
          exitCode === null &&
          signal === undefined &&
          typeof code === "number"
        ) {
          exitCode = code;
        }
        // The remote side is gone. Stop a producer that is still writing;
        // its close handler reports the failure.
        if (
          producer !== undefined &&
          producer.exitCode === null &&
          producer.signalCode === null
        ) {
          producer.kill("SIGTERM");
        }
        closed.resolve();
      });
      await Promise.all([closed.promise, producerDone ?? Promise.resolve()]);
      if (connection.dead) {
        throw new Error("SSH connection closed before the command completed");
      }
      return result();
    } finally {
      clearTimeout(timer);
    }
  }
}

function shellInvocation(
  command: RemoteCommand,
  shell: ShellSpec = {},
): string {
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

  const body = Array.isArray(command)
    ? `exec ${command.map(shlexQuote).join(" ")}`
    : command.script;
  const script = [...setup, body].join(" && ");
  return `${shlexQuote(binary)} -c ${shlexQuote(script)}`;
}

/**
 * Wrap the invocation in the privilege of the profile.
 *
 * The profile is the only source of privilege: the command runs as the user
 * of the connection, or through `sudo -n` when the profile is privileged.
 */
function privilegedInvocation(profile: SshProfile, invocation: string): string {
  return profile.sudo ? `sudo -n ${invocation}` : invocation;
}

/** Run one command on the target through an explicit shell; sudo wraps the shell process. */
export async function exec(
  profile: SshProfile,
  command: RemoteCommand,
  { timeoutSec = 300, shell }: SshRunOptions = {},
): Promise<RemoteRunResult> {
  const target = privilegedInvocation(profile, shellInvocation(command, shell));
  return withConnection(profile, (connection) =>
    executeOnConnection(connection, target, timeoutSec, 16 * 1024 * 1024),
  );
}

/** Run one shell command locally on the laptop (op CLI, pipes into ssh). */
export async function execLocal(
  command: string[],
  { timeoutSec = 300 }: { timeoutSec?: number } = {},
): Promise<RemoteRunResult> {
  const { promise, resolve, reject } = Promise.withResolvers<RemoteRunResult>();
  execFile(
    command[0],
    command.slice(1),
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
  command: string[],
  options: { okExitCodes?: number[] | "any"; timeoutSec?: number } = {},
): Promise<RemoteRunResult> {
  const { okExitCodes, ...rest } = options;
  const result = await execLocal(command, rest);
  assertOk(command[0], result, okExitCodes);
  return result;
}

/** Run a local shell prefix and pipe its stdout through a remote ShellSpec. */
export async function pipeIntoSsh(
  profile: SshProfile,
  localPrefix: LocalProducer,
  remoteCommand: RemoteCommand,
  { timeoutSec = 120, shell }: SshRunOptions = {},
): Promise<RemoteRunResult> {
  const target = privilegedInvocation(
    profile,
    shellInvocation(remoteCommand, shell),
  );
  return withConnection(profile, (connection) =>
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
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const run = (): void => {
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
  };
  run();
  return promise;
}

/**
 * Write a file on the target host.
 *
 * The content is staged over SFTP in /tmp as the SSH user and then copied
 * into place by a privileged `install` that carries the mode, owner, and
 * group in one step, so the destination is owned by its declared owner from
 * the moment it is created. The staging file is removed afterwards.
 *
 * The placement is not atomic: /tmp is a different filesystem than the
 * destination, so a reader may observe a partially written file during the
 * copy, and an interrupted copy leaves a truncated file until the next
 * apply heals it. Nothing reads these files mid-apply; the reloads that
 * consume them run after apply completes.
 */
export async function writeFile(
  profile: SshProfile,
  remotePath: string,
  content: string,
  {
    mode,
    owner,
    group,
    timeoutSec = 120,
  }: {
    mode?: string;
    owner?: string;
    group?: string;
    timeoutSec?: number;
  } = {},
): Promise<void> {
  const staging = `/tmp/lab-upload-${crypto.randomUUID().slice(0, 8)}`;
  const data = Buffer.from(content, "utf8");
  await withConnection(profile, (connection) =>
    writeSftpOnce(connection, staging, data, timeoutSec),
  );
  const commands = [
    [
      "install",
      "-m",
      mode ?? "0600",
      ...(owner === undefined ? [] : ["-o", owner]),
      ...(group === undefined ? [] : ["-g", group]),
      "--",
      staging,
      remotePath,
    ],
    // install copies rather than moves, and the staging content can carry
    // secret values, so the staging file must not outlive the write.
    ["rm", "-f", "--", staging],
  ];
  for (const command of commands) {
    const result = await exec(profile, command, { timeoutSec });
    assertOk(command[0], result);
  }
}

/**
 * Verify that the target is reachable and that its host key still matches the
 * pinned fingerprint. A mismatching host key fails the connection.
 */
export async function probeHost(profile: SshProfile): Promise<void> {
  await connectionFor(profile);
}

/**
 * Transport operations the `Ssh` model needs.
 *
 * The model depends on this interface, not on the ssh2 client, so the model
 * can be exercised without a network and without the deployment configuration.
 */
export interface SshTransport {
  /** Run one command on the target host. */
  exec(
    profile: SshProfile,
    command: RemoteCommand,
    options: SshRunOptions,
  ): Promise<RemoteRunResult>;
  /** Run a local command and pipe its stdout into a remote command. */
  pipe(
    profile: SshProfile,
    localPrefix: LocalProducer,
    remoteCommand: RemoteCommand,
    options: SshRunOptions,
  ): Promise<RemoteRunResult>;
  /** Write a file on the target host, staged and moved into place. */
  writeFile(
    profile: SshProfile,
    remotePath: string,
    content: string,
    options: {
      mode?: string;
      owner?: string;
      group?: string;
      timeoutSec?: number;
    },
  ): Promise<void>;
  /** Verify that the target host is reachable and its host key is pinned. */
  probe(profile: SshProfile): Promise<void>;
}

/** The transport backed by the ssh2 client. */
export const nodeSshTransport: SshTransport = {
  exec: (profile, command, options) => exec(profile, command, options),
  pipe: (profile, localPrefix, remoteCommand, options) =>
    pipeIntoSsh(profile, localPrefix, remoteCommand, options),
  writeFile: (profile, remotePath, content, options) =>
    writeFile(profile, remotePath, content, options),
  probe: (profile) => probeHost(profile),
};
