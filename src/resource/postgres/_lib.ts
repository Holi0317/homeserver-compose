import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import {
  modelErrorMessage,
  type ExclusiveHandlerContext,
  type ModelContext,
} from "../../runtime/model.ts";
import { sshProfileRegistry } from "../ssh/profiles.ts";
import {
  sshTarget,
  type SshExecResult,
  type SshTarget,
} from "../ssh/service.ts";

export const PostgresTargetSpecSchema = z.strictObject({
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  /** Per-command timeout passed to the SSH model. */
  timeoutSeconds: z.number().int().positive().default(300),
  /** Name of the running PostgreSQL container. */
  containerName: z.string().min(1).default("postgres"),
});

export type PostgresTargetSpec = z.input<typeof PostgresTargetSpecSchema>;

export interface ResolvedPostgresTarget {
  ssh: string;
  fingerprint: string;
  podmanUser: string;
}

export async function resolvePostgresTarget(
  ctx: ModelContext,
  ssh?: string,
): Promise<ResolvedPostgresTarget> {
  return await ctx.run("resolve-postgres-target", () => {
    try {
      const name = ssh ?? sshProfileRegistry.defaultName();
      const profile = sshProfileRegistry.resolve(name);
      return {
        ssh: name,
        fingerprint: profile.hostKeyFingerprint,
        podmanUser: profile.sudo ? "root" : profile.user,
      };
    } catch (error) {
      throw new TerminalError(modelErrorMessage(error));
    }
  });
}

export function postgresTarget(
  spec: ResolvedPostgresTarget & {
    containerName: string;
  },
  name: string,
): string {
  return JSON.stringify([
    spec.fingerprint,
    spec.podmanUser,
    spec.containerName,
    name,
  ]);
}

const SystemIdentifier = z.string().regex(/^-?[1-9]\d{0,18}$/);
export const PostgresOid = z.string().regex(/^[1-9]\d{0,9}$/);
export const PostgresIdentity = z.strictObject({
  systemIdentifier: SystemIdentifier,
  oid: PostgresOid,
});
export type PostgresIdentity = z.output<typeof PostgresIdentity>;

export const PostgresCatalogSchema = z.strictObject({
  systemIdentifier: SystemIdentifier.nullable(),
});

/** Observe the cluster and the selected catalog row in the same SQL statement. */
export function postgresCatalogQuery(rowQuery: string): string {
  return `SELECT pg_catalog.json_build_object(
    'systemIdentifier', CASE
      WHEN pg_catalog.has_function_privilege('pg_catalog.pg_control_system()', 'EXECUTE')
      THEN (SELECT system_identifier::text FROM pg_catalog.pg_control_system())
    END,
    'row', (SELECT pg_catalog.row_to_json(resource) FROM (${rowQuery}) AS resource)
  );`;
}

export function readPostgresCatalog<T extends z.ZodType>(
  schema: T,
  stdout: string,
): z.output<T> {
  try {
    return schema.parse(JSON.parse(stdout));
  } catch {
    throw new Error(
      "Cannot verify PostgreSQL catalog response; check the server and psql output",
    );
  }
}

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
export function psqlCommand(containerName: string, database: string): string[] {
  return [
    "podman",
    "exec",
    "-i",
    containerName,
    "psql",
    "-U",
    "postgres",
    "-d",
    database,
  ];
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
 * Callers must invoke this inside withSecret so the password never leaves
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

/** Run psql with SQL piped through the SSH model's stdin transport. */
export async function execPsql(
  ctx: ExclusiveHandlerContext,
  spec: PostgresTargetSpec & ResolvedPostgresTarget,
  database: string,
  sql: string,
  options: { tuplesOnly?: boolean } = {},
): Promise<SshExecResult> {
  const target: SshTarget = sshTarget(ctx, spec.ssh);
  const flags = options.tuplesOnly ? ["-qAt"] : [];
  const psql = [
    ...psqlCommand(spec.containerName ?? "postgres", database),
    "-X",
    ...flags,
    "-v",
    "ON_ERROR_STOP=1",
  ];
  return await target.pipeExec({
    localPrefix: { text: `${sql}\n` },
    command: [
      "sh",
      "-ec",
      'if [ "$(id -un)" != "$1" ]; then echo "PostgreSQL Podman account changed" >&2; exit 1; fi; shift; exec "$@"',
      "postgres-podman-account",
      spec.podmanUser,
      ...psql,
    ],
    timeoutSec: spec.timeoutSeconds ?? 300,
    expectedHostKeyFingerprint: spec.fingerprint,
  });
}
