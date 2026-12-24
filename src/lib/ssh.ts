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
import {
  buildRunnerRequest,
  digestFromShaOutput,
  parseRunnerTrailer,
  RUNNER_VERSION,
  runnerBytes,
  runnerDigestCheck,
  runnerInstallCommands,
  runnerInvocation,
  runnerSha256,
  runnerStagingPath,
  type ScriptShell,
} from "./runner.ts";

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
  /**
   * Absolute path of the runner on the target.
   *
   * Defaults per privilege: `/usr/local/lib/offswamp/runner.py` (root-owned)
   * on a privileged profile, `~/.local/lib/offswamp/runner.py` otherwise.
   */
  runnerPath: z.string().min(1).optional(),
});

export type SshProfile = z.infer<typeof SshProfileSchema>;

/** Options of one remote command. */
export interface SshRunOptions {
  /** Wall-clock limit of the command, in seconds. */
  timeoutSec?: number;
  /** Shell the command runs in. */
  shell?: ShellSpec;
}

/**
 * One remote command, in the shape of a GitHub Actions step:
 *
 * - `string[]` is argv mode: one program, executed directly with no shell and
 *   no quoting. Prefer it whenever a single program suffices.
 * - `{ script }` is a `run:` block: the runner stages the source to a
 *   private temp file and executes it through the interpreter named in
 *   `shell.shell` — `bash --noprofile --norc -e -o pipefail` by default, so
 *   a failing command or pipeline fails the script (`$0` names the staged
 *   file; use `trap … EXIT` for cleanup). The script must be a constant
 *   string. Pass every dynamic value through `shell.env` (like a step's
 *   `env:`) and never interpolate it into the script source, not even with
 *   `shlexQuote`. Bulk data and secrets travel on the channel's stdin via
 *   `pipeExec`, never in argv or script source.
 */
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
  /** Environment variables set for the command, in the child process. */
  env?: Readonly<Record<string, string>>;
  /** Working directory for the command. */
  cwd?: string;
  /** Octal process mask, e.g. `027`. */
  umask?: string;
  /**
   * Interpreter a script runs through, like a GitHub Actions `shell:`
   * value: a preset name (`bash` — the default, `sh`, `python`) or an argv
   * template whose `{0}` word is the staged script path. Script mode only.
   */
  shell?: ScriptShell;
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
  /** Digest of the runner bytes this connection already verified. */
  runnerDigest?: string;
  /** Latest runner install attempt, settled either way. */
  runnerInstall?: Promise<void>;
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

/** One channel run: a constant command plus its stdin and output policy. */
interface ChannelRun {
  /** Constant command string sent to the channel. */
  command: string;
  /** Wall-clock limit of the run, in seconds. */
  timeoutSec: number;
  /** Output limit of stdout, stderr and any local producer error output. */
  maxBuffer: number;
  /** Local argv producer or literal stdin piped into the channel. */
  localPrefix?: LocalProducer;
  /** Runner request bytes written before any stdin payload. */
  requestPrefix?: Buffer;
  /** Nonce of the runner result trailer on stderr. */
  nonce?: string;
}

function executeOnConnection(
  connection: PooledConnection,
  run: ChannelRun,
): Promise<RemoteRunResult> {
  const { promise, resolve, reject } = Promise.withResolvers<RemoteRunResult>();
  runChannel().then(resolve, reject);
  return promise;

  async function runChannel(): Promise<RemoteRunResult> {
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
      if (outputBytes > run.maxBuffer) {
        fail(new Error(`SSH output exceeded ${run.maxBuffer} bytes`));
        return;
      }
      target.push(chunk);
    };

    if (run.timeoutSec > 0) {
      timer = setTimeout(() => {
        complete(() => {
          producer?.kill("SIGTERM");
          channel?.close();
          resolve({ ...result(), exitCode: null });
        });
      }, run.timeoutSec * 1000);
    }

    try {
      const openedChannel = Promise.withResolvers<ClientChannel>();
      connection.client.exec(run.command, (error, opened) => {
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
          run.localPrefix !== undefined &&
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
      if (run.requestPrefix !== undefined) ch.write(run.requestPrefix);
      if (run.localPrefix === undefined) {
        ch.end();
      } else if ("text" in run.localPrefix) {
        ch.end(run.localPrefix.text);
      } else {
        const [binary, ...args] = run.localPrefix.argv;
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
          const filter = run.localPrefix.stripNewlines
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
      if (run.nonce === undefined) return result();
      // The trailer, not the channel exit status, is the runner's answer.
      return runnerChannelResult(run.nonce, stdout, localStderr, stderr);
    } finally {
      clearTimeout(timer);
    }
  }
}
/**
 * Map one runner invocation to its result document.
 *
 * The trailer is located by nonce and stripped from the reported stderr;
 * child output in front of it stays intact.
 */
function runnerChannelResult(
  nonce: string,
  stdout: Buffer[],
  localStderr: Buffer[],
  stderr: Buffer[],
): RemoteRunResult {
  const remoteStderr = Buffer.concat(stderr);
  const outcome = parseRunnerTrailer(remoteStderr, nonce);
  if (outcome === null) {
    throw new Error(
      "the remote runner did not report a result; it may be missing or " +
        `outdated on the target. stderr: ${remoteStderr.toString("utf8").slice(-500)}`,
    );
  }
  const { result, stderr: childStderr } = outcome;
  if (result.v !== RUNNER_VERSION) {
    throw new Error(
      `remote runner protocol mismatch: target reports v${result.v}, ` +
        `controller expects v${RUNNER_VERSION}. Reinstall the runner.`,
    );
  }
  if (result.error !== undefined) {
    throw new Error(`the remote runner rejected the request: ${result.error}`);
  }
  return {
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat([...localStderr, childStderr]).toString("utf8"),
    exitCode: result.exitCode,
  };
}

/** Run one constant bootstrap command on a live connection. */
function rawExec(
  connection: PooledConnection,
  command: string,
  timeoutSec: number,
): Promise<RemoteRunResult> {
  return executeOnConnection(connection, {
    command,
    timeoutSec,
    maxBuffer: 1024 * 1024,
  });
}

/**
 * Ensure the installed runner matches this repository's runner bytes.
 *
 * The digest check runs with the profile's privilege, so a privileged
 * profile verifies a root-owned runner as root. A mismatch reinstalls the
 * runner before the next command; installs are serialized per connection.
 */
async function ensureRunner(
  connection: PooledConnection,
  profile: SshProfile,
): Promise<void> {
  const digest = runnerSha256();
  if (connection.runnerDigest === digest) return;
  const verify = await rawExec(connection, runnerDigestCheck(profile), 60);
  if (verify.exitCode === 0 && digestFromShaOutput(verify.stdout) === digest) {
    connection.runnerDigest = digest;
    return;
  }
  const attempt = (connection.runnerInstall ?? Promise.resolve()).then(() =>
    installRunner(connection, profile, digest),
  );
  connection.runnerInstall = attempt.then(
    () => undefined,
    () => undefined,
  );
  await attempt;
  connection.runnerDigest = digest;
}

/** Stage the runner bytes over SFTP and install them into place. */
async function installRunner(
  connection: PooledConnection,
  profile: SshProfile,
  digest: string,
): Promise<void> {
  const staging = runnerStagingPath(digest);
  await writeSftpOnce(connection, staging, runnerBytes(), 60);
  for (const command of runnerInstallCommands(profile, staging)) {
    const result = await rawExec(connection, command, 60);
    if (result.exitCode !== 0) {
      throw new Error(
        `runner bootstrap failed on ${poolKey(profile)}: ${command} exited ` +
          `${result.exitCode}: ${result.stderr.trim()}`,
      );
    }
  }
  const verify = await rawExec(connection, runnerDigestCheck(profile), 60);
  if (verify.exitCode !== 0 || digestFromShaOutput(verify.stdout) !== digest) {
    throw new Error(
      `the runner install on ${poolKey(profile)} did not converge; ` +
        `expected sha256 ${digest}`,
    );
  }
}

/**
 * Run one command on the target through the installed runner: argv mode
 * executes the program directly, and the profile's privilege wraps the
 * runner process.
 */
export async function exec(
  profile: SshProfile,
  command: RemoteCommand,
  { timeoutSec = 300, shell }: SshRunOptions = {},
): Promise<RemoteRunResult> {
  return withConnection(profile, async (connection) => {
    await ensureRunner(connection, profile);
    const { nonce, payload } = buildRunnerRequest(
      command,
      shell ?? {},
      timeoutSec,
    );
    return executeOnConnection(connection, {
      command: runnerInvocation(profile),
      timeoutSec,
      maxBuffer: 16 * 1024 * 1024,
      requestPrefix: payload,
      nonce,
    });
  });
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

/** Run a local shell prefix and stream its stdout into a remote command. */
export async function pipeIntoSsh(
  profile: SshProfile,
  localPrefix: LocalProducer,
  remoteCommand: RemoteCommand,
  { timeoutSec = 120, shell }: SshRunOptions = {},
): Promise<RemoteRunResult> {
  return withConnection(profile, async (connection) => {
    await ensureRunner(connection, profile);
    const { nonce, payload } = buildRunnerRequest(
      remoteCommand,
      shell ?? {},
      timeoutSec,
    );
    return executeOnConnection(connection, {
      command: runnerInvocation(profile),
      timeoutSec,
      maxBuffer: 1024 * 1024,
      localPrefix,
      requestPrefix: payload,
      nonce,
    });
  });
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
