import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import * as z from "zod";
import type { RemoteCommand, ShellSpec, SshProfile } from "./transport.ts";

/**
 * The remote runner: the execution substrate the transport installs on every
 * target (design/remote-execution.md).
 *
 * Remote commands do not run through the target's login shell. They run
 * through `runner/offswamp_runner.py`, a single-file, stdlib-only Python 3
 * program the transport installs at a fixed per-target path and verifies by
 * sha256 before use. Every invocation then sends a constant command string,
 * `python3 <runner path>` (wrapped in the profile's privilege), and all
 * dynamic data crosses the channel inside the length-prefixed request.
 */

/** Wire protocol version shared by the runner and this controller. */
export const RUNNER_VERSION = 2;

/**
 * Preset script interpreters, in the shape of a GitHub Actions `shell:`
 * value. The controller resolves the name into an argv template; `{0}` is
 * the argv word the runner replaces with the staged script path. The
 * default is the hardened `bash` of an explicit GHA `shell: bash`, not the
 * `bash -e` GHA uses for unspecified shells.
 */
export const SCRIPT_INTERPRETERS = {
  bash: ["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "{0}"],
  sh: ["sh", "-e", "{0}"],
  python: ["python3", "{0}"],
} as const satisfies Record<string, readonly string[]>;

/** A script interpreter: a preset name, or an argv template with `{0}`. */
export type ScriptShell = keyof typeof SCRIPT_INTERPRETERS | readonly string[];

/** Resolve a script interpreter into an argv template. */
export function interpreterArgv(shell: ScriptShell | undefined): string[] {
  if (shell === undefined) return [...SCRIPT_INTERPRETERS.bash];
  if (typeof shell === "string") {
    const preset = (SCRIPT_INTERPRETERS as Record<string, readonly string[]>)[
      shell
    ];
    if (preset === undefined) {
      throw new TypeError(
        `Unknown script interpreter: ${shell}. Supported: ${Object.keys(
          SCRIPT_INTERPRETERS,
        ).join(", ")}`,
      );
    }
    return [...preset];
  }
  if (shell.filter((word) => word === "{0}").length !== 1) {
    throw new TypeError(
      "A custom script interpreter template needs exactly one '{0}' word",
    );
  }
  return [...shell];
}

/** The runner source as shipped in this repository. */
export const RUNNER_SOURCE_PATH = fileURLToPath(
  new URL("../../../runner/offswamp_runner.py", import.meta.url),
);

let cachedRunnerBytes: Buffer | undefined;
let cachedRunnerSha256: string | undefined;

/** The runner bytes shipped in this repository. */
export function runnerBytes(): Buffer {
  cachedRunnerBytes ??= readFileSync(RUNNER_SOURCE_PATH);
  return cachedRunnerBytes;
}

/** sha256 of the runner bytes, hex encoded. */
export function runnerSha256(): string {
  cachedRunnerSha256 ??= createHash("sha256")
    .update(runnerBytes())
    .digest("hex");
  return cachedRunnerSha256;
}

/**
 * Path of the runner on the target: the configured path, or the fixed
 * default of the profile's privilege.
 *
 * A privileged profile runs the runner as root, so the default lives in a
 * root-owned location: a runner in a user-writable directory would be a
 * privilege escalation. An unprivileged profile keeps the runner in the
 * SSH user's home; the leading `~` is expanded by the login shell, and the
 * path stays a constant command string.
 */
export function runnerPath(profile: SshProfile): string {
  return (
    profile.runnerPath ??
    (profile.sudo
      ? "/usr/local/lib/offswamp/runner.py"
      : "~/.local/lib/offswamp/runner.py")
  );
}

/**
 * Quote a string for safe use as a single literal word in a POSIX shell.
 *
 * After the runner is installed this is needed only by the bootstrap itself
 * (digest check, staged install), whose every dynamic token is a
 * transport-owned path: no caller data crosses shell source anywhere.
 */
export function shlexQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function sudoPrefix(profile: SshProfile): string {
  return profile.sudo ? "sudo -n " : "";
}

/**
 * The constant command string of one runner invocation. The profile's
 * privilege wraps the runner process; the runner never escalates the command
 * it runs.
 */
export function runnerInvocation(profile: SshProfile): string {
  return `${sudoPrefix(profile)}python3 ${shlexQuote(runnerPath(profile))}`;
}

/** Constant staging path of one runner install; derived from the digest. */
export function runnerStagingPath(digest: string): string {
  return `/tmp/.offswamp-runner.${digest.slice(0, 8)}`;
}

/** The bootstrap command that reports the installed runner's digest. */
export function runnerDigestCheck(profile: SshProfile): string {
  return `${sudoPrefix(profile)}sha256sum -- ${shlexQuote(runnerPath(profile))}`;
}

/**
 * The constant commands that install the staged runner bytes. On a
 * privileged profile the target is root-owned (`-o 0 -g 0`) and the digest
 * was verified as root through the same `sudo -n` prefix.
 */
export function runnerInstallCommands(
  profile: SshProfile,
  staging: string,
): string[] {
  const path = runnerPath(profile);
  const directory = dirname(path);
  const ownership = profile.sudo ? ["-o", "0", "-g", "0"] : [];
  return [
    `${sudoPrefix(profile)}install -d -m 0755 -- ${shlexQuote(directory)}`,
    `${sudoPrefix(profile)}install -m 0755 ${ownership.join(" ")}${ownership.length > 0 ? " " : ""}-- ${shlexQuote(staging)} ${shlexQuote(path)}`,
    `rm -f -- ${shlexQuote(staging)}`,
  ];
}

/** First whitespace-separated token of a `sha256sum` line. */
export function digestFromShaOutput(stdout: string): string | null {
  const token = stdout.trim().split(/\s+/)[0];
  return /^[0-9a-f]{64}$/.test(token ?? "") ? token : null;
}

/** A runner request with the nonce that identifies its result trailer. */
export interface RunnerRequest {
  /** Nonce carried by the request and echoed in the result trailer. */
  nonce: string;
  /** Length-prefixed request bytes written to the channel. */
  payload: Buffer;
}

/**
 * Build one runner request: dynamic data stays in the JSON document, never
 * in shell source.
 */
export function buildRunnerRequest(
  command: RemoteCommand,
  shell: ShellSpec,
  timeoutSec: number,
): RunnerRequest {
  const request: Record<string, unknown> = {
    v: RUNNER_VERSION,
    nonce: randomBytes(8).toString("hex"),
  };

  if (Array.isArray(command)) {
    if (command.length === 0 || command[0].length === 0) {
      throw new TypeError(
        "argv must be a non-empty list with a non-empty program",
      );
    }
    if (shell.shell !== undefined) {
      throw new TypeError("shell applies only to script mode");
    }
    if (command.includes("{0}")) {
      throw new TypeError(
        '"{0}" is the script path placeholder; use script mode',
      );
    }
    request.argv = command;
  } else {
    if (command.script.length === 0) {
      throw new TypeError("script must be a non-empty string");
    }
    request.argv = interpreterArgv(shell.shell);
    request.script = command.script;
  }

  const env = shell.env ?? {};
  const names = Object.keys(env);
  for (const name of names) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new TypeError(`Invalid shell environment variable name: ${name}`);
    }
  }
  if (names.length > 0) request.env = env;
  if (shell.cwd !== undefined) request.cwd = shell.cwd;
  if (shell.umask !== undefined) {
    if (
      !/^[0-7]{1,4}$/.test(shell.umask) ||
      Number.parseInt(shell.umask, 8) > 0o777
    ) {
      throw new TypeError(
        "Shell umask must be an octal value from 0 through 0777",
      );
    }
    request.umask = shell.umask;
  }
  request.timeoutMs = timeoutSec * 1000;

  const json = Buffer.from(JSON.stringify(request), "utf8");
  const payload = Buffer.alloc(4 + json.length);
  payload.writeUInt32BE(json.length, 0);
  payload.set(json, 4);
  return { nonce: request.nonce as string, payload };
}

/** Result document the runner appends to stderr after the child output. */
export const RunnerResultSchema = z.strictObject({
  /** Protocol version of the runner that produced the result. */
  v: z.number().int(),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  timedOut: z.boolean(),
  /** Runner-level failure message; the child never ran. */
  error: z.string().optional(),
});

export type RunnerResult = z.infer<typeof RunnerResultSchema>;

/** A parsed result trailer together with the child stderr in front of it. */
export interface RunnerOutcome {
  result: RunnerResult;
  stderr: Buffer;
}

/**
 * Find the result trailer by nonce at the end of the remote stderr and
 * split it off. Child output cannot be mistaken for the trailer: the nonce
 * is random per request and never reaches the child.
 */
export function parseRunnerTrailer(
  remoteStderr: Buffer,
  nonce: string,
): RunnerOutcome | null {
  const marker = Buffer.from(`\0offswamp:${nonce}:`, "utf8");
  const index = remoteStderr.lastIndexOf(marker);
  if (index === -1) return null;
  let trailer = remoteStderr.subarray(index + marker.length).toString("utf8");
  if (trailer.endsWith("\n")) trailer = trailer.slice(0, -1);
  let result: unknown;
  try {
    result = JSON.parse(trailer);
  } catch {
    return null;
  }
  return {
    result: RunnerResultSchema.parse(result),
    stderr: remoteStderr.subarray(0, index),
  };
}
