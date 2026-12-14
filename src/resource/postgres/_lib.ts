import * as z from "zod";
import type { ExclusiveHandlerContext } from "../../lib/model.ts";
import { shlexQuote } from "../../lib/ssh.ts";
import { sshTarget, type SshExecResult, type SshTarget } from "../ssh.ts";

export const PostgresTargetSpecSchema = z.strictObject({
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  sudo: z.boolean().optional(),
  /** Per-command timeout passed to the SSH model. */
  timeoutSeconds: z.number().int().positive().default(300),
  /** Name of the running PostgreSQL container. */
  containerName: z.string().min(1).default("postgres"),
});

export type PostgresTargetSpec = z.input<typeof PostgresTargetSpecSchema>;

/** Quote a string as a safe single PostgreSQL identifier. */
export function pgIdent(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

/** Quote a string as a safe PostgreSQL string literal. */
export function pgLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Build a plain argv chain inside the managed container. SQL is supplied on
 * stdin, never interpolated into the remote shell command.
 */
export function psqlCommand(containerName: string, database: string): string {
  return `podman exec -i ${shlexQuote(containerName)} psql -U postgres -d ${pgIdent(database)}`;
}

const SCRAM_ITERATIONS = 4096;

function b64(bytes: ArrayBuffer): string {
  let text = "";
  for (const byte of new Uint8Array(bytes)) {
    text += String.fromCharCode(byte);
  }
  return btoa(text);
}

async function hmac(key: ArrayBuffer, label: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    new TextEncoder().encode(label),
  );
}

/**
 * Compute the non-plaintext verifier stored by PostgreSQL in pg_authid.
 * Callers must invoke this inside withOpSecret so the password never leaves
 * the consuming activity; the returned verifier may safely be journaled.
 */
export async function scramSha256Verifier(
  password: string,
  saltInput?: Uint8Array,
): Promise<string> {
  const source = saltInput ?? crypto.getRandomValues(new Uint8Array(16));
  const salt = source.slice().buffer as ArrayBuffer;
  const passwordKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const saltedPassword = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations: SCRAM_ITERATIONS,
    },
    passwordKey,
    256,
  );
  const clientKey = await hmac(saltedPassword, "Client Key");
  const storedKey = await crypto.subtle.digest("SHA-256", clientKey);
  const serverKey = await hmac(saltedPassword, "Server Key");
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${b64(salt)}$${b64(storedKey)}:${b64(serverKey)}`;
}

export function parsePgBoolean(value: string): boolean {
  return value === "t" || value === "true";
}

export function parsePipeRow(stdout: string): string[] | null {
  const row = stdout.trim();
  return row ? row.split("|") : null;
}

/** Run psql with SQL piped through the SSH model's stdin transport. */
export async function execPsql(
  ctx: ExclusiveHandlerContext,
  spec: PostgresTargetSpec,
  database: string,
  sql: string,
  options: { tuplesOnly?: boolean } = {},
): Promise<SshExecResult> {
  const target: SshTarget = sshTarget(ctx, spec.ssh);
  const flags = options.tuplesOnly ? " -At" : "";
  return await target.pipeExec({
    localPrefix: `printf '%s\\n' ${shlexQuote(sql)}`,
    command: `${psqlCommand(spec.containerName ?? "postgres", database)}${flags} -v ON_ERROR_STOP=1`,
    sudo: spec.sudo ?? false,
    timeoutSec: spec.timeoutSeconds ?? 300,
  });
}
