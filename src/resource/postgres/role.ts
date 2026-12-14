import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../lib/model.ts";
import { withOpSecret } from "../../lib/secrets.ts";
import {
  execPsql,
  parsePgBoolean,
  parsePipeRow,
  pgIdent,
  pgLiteral,
  PostgresTargetSpecSchema,
  scramSha256Verifier,
} from "./_lib.ts";

const RoleNameSchema = z
  .string()
  .min(1)
  .max(63)
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]*$/,
    "Role names must contain only letters, digits, and underscores",
  );

export const PostgresRoleSpecSchema = z.strictObject({
  ...PostgresTargetSpecSchema.shape,
  roleName: RoleNameSchema,
  login: z.boolean().default(true),
  superuser: z.boolean().optional(),
  createdb: z.boolean().optional(),
  createrole: z.boolean().optional(),
  inherit: z.boolean().optional(),
  replication: z.boolean().optional(),
  bypassRls: z.boolean().optional(),
  connectionLimit: z.number().int().min(-1).optional(),
  /** 1Password reference; its resolved value is never journaled. */
  passwordOpReference: z.string().min(1).optional(),
});

export type PostgresRoleSpec = z.input<typeof PostgresRoleSpecSchema>;
type ResolvedPostgresRoleSpec = z.output<typeof PostgresRoleSpecSchema>;

export interface PostgresRoleObserved {
  exists: boolean;
  roleName: string;
  login?: boolean;
  superuser?: boolean;
  createdb?: boolean;
  createrole?: boolean;
  inherit?: boolean;
  replication?: boolean;
  bypassRls?: boolean;
  connectionLimit?: number;
}

export interface PostgresRoleRefreshResult {
  converged: boolean;
  observed: PostgresRoleObserved;
}

export interface PostgresRoleApplyResult {
  changed: boolean;
  roleName: string;
}

export interface PostgresRoleResource {
  key: string;
  spec: PostgresRoleSpec;
}

type RoleRow = Required<Omit<PostgresRoleObserved, "exists">>;

const DestroyArgsSchema = z.strictObject({
  allowDestroy: z.boolean().default(false),
});

function roleQuery(roleName: string): string {
  return `SELECT rolname, rolcanlogin::text, rolsuper::text, rolcreatedb::text, rolcreaterole::text, rolinherit::text, rolreplication::text, rolbypassrls::text, rolconnlimit::text FROM pg_roles WHERE rolname = ${pgLiteral(roleName)};`;
}

async function inspectRole(
  ctx: Parameters<typeof execPsql>[0],
  spec: ResolvedPostgresRoleSpec,
): Promise<RoleRow | null> {
  const result = await execPsql(
    ctx,
    spec,
    "postgres",
    roleQuery(spec.roleName),
    {
      tuplesOnly: true,
    },
  );
  const row = parsePipeRow(result.stdout);
  if (!row || row.length !== 9) return null;
  return {
    roleName: row[0],
    login: parsePgBoolean(row[1]),
    superuser: parsePgBoolean(row[2]),
    createdb: parsePgBoolean(row[3]),
    createrole: parsePgBoolean(row[4]),
    inherit: parsePgBoolean(row[5]),
    replication: parsePgBoolean(row[6]),
    bypassRls: parsePgBoolean(row[7]),
    connectionLimit: Number.parseInt(row[8], 10),
  };
}

function observedRole(
  spec: ResolvedPostgresRoleSpec,
  row: RoleRow | null,
): PostgresRoleObserved {
  return {
    exists: row !== null,
    roleName: spec.roleName,
    ...(row === null
      ? {}
      : {
          login: row.login,
          superuser: row.superuser,
          createdb: row.createdb,
          createrole: row.createrole,
          inherit: row.inherit,
          replication: row.replication,
          bypassRls: row.bypassRls,
          connectionLimit: row.connectionLimit,
        }),
  };
}

function roleMatches(
  spec: ResolvedPostgresRoleSpec,
  row: RoleRow | null,
): boolean {
  if (row === null || row.login !== spec.login) return false;
  const attributes = [
    "superuser",
    "createdb",
    "createrole",
    "inherit",
    "replication",
    "bypassRls",
    "connectionLimit",
  ] as const;
  return attributes.every(
    (key) => spec[key] === undefined || row[key] === spec[key],
  );
}

function roleAttributeClauses(
  spec: ResolvedPostgresRoleSpec,
  creating: boolean,
): string[] {
  const clauses = [spec.login ? "LOGIN" : "NOLOGIN"];
  const booleanAttributes = [
    ["superuser", "SUPERUSER", "NOSUPERUSER"],
    ["createdb", "CREATEDB", "NOCREATEDB"],
    ["createrole", "CREATEROLE", "NOCREATEROLE"],
    ["inherit", "INHERIT", "NOINHERIT"],
    ["replication", "REPLICATION", "NOREPLICATION"],
    ["bypassRls", "BYPASSRLS", "NOBYPASSRLS"],
  ] as const;
  for (const [key, enabled, disabled] of booleanAttributes) {
    const value = spec[key];
    if (creating || value !== undefined)
      clauses.push(value ? enabled : disabled);
  }
  if (spec.connectionLimit !== undefined) {
    clauses.push(`CONNECTION LIMIT ${spec.connectionLimit}`);
  } else if (creating) {
    clauses.push("CONNECTION LIMIT -1");
  }
  return clauses;
}

/** The callback returns SQL containing only the server-stored verifier. */
async function roleSql(
  ctx: Parameters<typeof execPsql>[0],
  spec: ResolvedPostgresRoleSpec,
  creating: boolean,
): Promise<string> {
  const build = (verifier?: string) => {
    const clauses = roleAttributeClauses(spec, creating);
    if (verifier !== undefined) clauses.push(`PASSWORD ${pgLiteral(verifier)}`);
    return `${creating ? "CREATE ROLE" : "ALTER ROLE"} ${pgIdent(spec.roleName)} WITH ${clauses.join(" ")};`;
  };
  if (spec.passwordOpReference === undefined) return build();
  return await withOpSecret(ctx, spec.passwordOpReference, async (password) =>
    build(await scramSha256Verifier(password)),
  );
}

export const postgresRole = defineModel({
  name: "PostgresRole",
  spec: PostgresRoleSpecSchema,
  snapshotSpec: (spec) => ({ ...spec }),
  snapshotError: (error, spec) =>
    modelErrorMessage(error, [spec.passwordOpReference]),

  refresh: {
    handler: async ({ ctx, spec }): Promise<PostgresRoleRefreshResult> => {
      const row = await inspectRole(ctx, spec);
      return {
        converged: roleMatches(spec, row),
        observed: observedRole(spec, row),
      };
    },
  },

  apply: {
    handler: async ({ ctx, spec }): Promise<PostgresRoleApplyResult> => {
      const before = await inspectRole(ctx, spec);
      // A password cannot be compared without exposing it. Re-apply its
      // verifier each time so a rotated 1Password value is converged.
      const passwordChanged = spec.passwordOpReference !== undefined;
      if (before === null || !roleMatches(spec, before) || passwordChanged) {
        await execPsql(
          ctx,
          spec,
          "postgres",
          await roleSql(ctx, spec, before === null),
        );
      }
      const after = await inspectRole(ctx, spec);
      if (after === null) {
        throw new Error(
          `PostgreSQL role ${spec.roleName} was not found after apply`,
        );
      }
      return {
        changed:
          before === null || !roleMatches(spec, before) || passwordChanged,
        roleName: after.roleName,
      };
    },
  },

  destroy: {
    args: DestroyArgsSchema,
    handler: async ({ ctx, spec, args }): Promise<{ destroyed: boolean }> => {
      if (!args.allowDestroy) {
        throw new TerminalError(
          `Destroying PostgreSQL role ${spec.roleName} requires allowDestroy=true`,
        );
      }
      await execPsql(
        ctx,
        spec,
        "postgres",
        `DROP ROLE IF EXISTS ${pgIdent(spec.roleName)};`,
      );
      return { destroyed: true };
    },
  },
});
