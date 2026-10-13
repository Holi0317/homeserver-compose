import { execFile } from "node:child_process";

/**
 * Transport primitives beneath every resource kind. Swamp delegated all
 * remote ops to its `@swamp/ssh` fleet model; here we shell out to OpenSSH
 * directly (Tailscale SSH to sg-athena, passwordless sudo).
 *
 * These are NOT convergent state: every function is a plain side effect and
 * callers must wrap them in `ctx.run(...)` so the restate journal records
 * each invocation and its result. No secret value may ever become a
 * ctx.run result (run outputs are journaled).
 */

export const ATHENA_HOST = "hollis.wu@sg-athena.tail351aa.ts.net";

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

export const SSH_BASE = [
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=10",
  "-o",
  "StrictHostKeyChecking=accept-new",
];

interface ExecOptions {
  sudo?: boolean;
  timeoutSec?: number;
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

/** Run one shell command remotely on athena. */
export async function exec(
  command: string,
  { sudo = false, timeoutSec = 300 }: ExecOptions = {},
): Promise<RemoteRunResult> {
  const inner = sudo ? `sudo -n ${command}` : command;
  const { promise, resolve, reject } = Promise.withResolvers<RemoteRunResult>();
  execFile(
    "ssh",
    [...SSH_BASE, ATHENA_HOST, "--", inner],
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

/** Splice a process stdin pipe into a remote command over ssh. */
export async function pipeIntoSsh(
  localPrefix: string,
  remoteCommand: string,
  { sudo = false, timeoutSec = 120 } = {},
): Promise<RemoteRunResult> {
  const target = sudo ? `sudo -n ${remoteCommand}` : remoteCommand;
  const { promise, resolve, reject } = Promise.withResolvers<RemoteRunResult>();
  execFile(
    "sh",
    [
      "-c",
      `${localPrefix} | ssh ${SSH_BASE.join(" ")} ${ATHENA_HOST} -- ${shlexQuote(target)}`,
    ],
    { timeout: timeoutSec * 1000, maxBuffer: 1024 * 1024 },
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
