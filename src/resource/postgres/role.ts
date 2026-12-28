import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../runtime/model.ts";
import { withSecret } from "../../secrets/restate.ts";
import { SecretRefSchema } from "../../secrets/store.ts";
import {
  execPsql,
  pgIdent,
  pgLiteral,
  postgresCatalogQuery,
  PostgresCatalogSchema,
  PostgresIdentity,
  PostgresOid,
  postgresTarget,
  PostgresTargetSpecSchema,
  readPostgresCatalog,
  type ResolvedPostgresTarget,
  resolvePostgresTarget,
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
  /** Logical reference for the role's password. */
  secretRef: SecretRefSchema.optional(),
});

export type PostgresRoleSpec = z.input<typeof PostgresRoleSpecSchema>;
type ResolvedPostgresRoleSpec = z.output<typeof PostgresRoleSpecSchema>;
type PreparedPostgresRoleSpec = ResolvedPostgresRoleSpec &
  ResolvedPostgresTarget;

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
  identity?: PostgresIdentity;
}

export interface PostgresRoleRefreshResult {
  converged: boolean;
  observed: PostgresRoleObserved;
}

export interface PostgresRoleApplyResult {
  changed: boolean;
  roleName: string;
  createdIdentity?: PostgresIdentity;
}

export interface PostgresRoleResource {
  key: string;
  spec: PostgresRoleSpec;
}

const RoleCatalogSchema = PostgresCatalogSchema.extend({
  row: z
    .strictObject({
      oid: PostgresOid,
      roleName: z.string(),
      login: z.boolean(),
      superuser: z.boolean(),
      createdb: z.boolean(),
      createrole: z.boolean(),
      inherit: z.boolean(),
      replication: z.boolean(),
      bypassRls: z.boolean(),
      connectionLimit: z.int(),
    })
    .nullable(),
});
type RoleInspection = z.output<typeof RoleCatalogSchema>;
type RoleRow = NonNullable<RoleInspection["row"]>;

const RoleDestroySpec = z.strictObject({
  ssh: z.string().min(1),
  containerName: z.string().min(1),
  roleName: RoleNameSchema,
  identity: PostgresIdentity,
});

const DestroyArgsSchema = z.strictObject({
  allowDestroy: z.boolean().default(false),
});

function roleQuery(roleName: string): string {
  return postgresCatalogQuery(`
    SELECT oid::text AS oid, rolname AS "roleName", rolcanlogin AS login,
      rolsuper AS superuser, rolcreatedb AS createdb, rolcreaterole AS createrole,
      rolinherit AS inherit, rolreplication AS replication, rolbypassrls AS "bypassRls",
      rolconnlimit AS "connectionLimit"
    FROM pg_catalog.pg_roles WHERE rolname = ${pgLiteral(roleName)}
  `);
}

async function inspectRole(
  ctx: Parameters<typeof execPsql>[0],
  spec: PreparedPostgresRoleSpec,
): Promise<RoleInspection> {
  const result = await execPsql(
    ctx,
    spec,
    "postgres",
    roleQuery(spec.roleName),
    {
      tuplesOnly: true,
    },
  );
  return readPostgresCatalog(RoleCatalogSchema, result.stdout);
}

function observedRole(
  spec: ResolvedPostgresRoleSpec,
  inspection: RoleInspection,
): PostgresRoleObserved {
  const { row } = inspection;
  const identity = roleIdentity(inspection);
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
    ...(identity ? { identity } : {}),
  };
}

function roleIdentity({
  row,
  systemIdentifier,
}: RoleInspection): PostgresIdentity | undefined {
  if (row && systemIdentifier) return { systemIdentifier, oid: row.oid };
}

function sameIdentity(
  expected: PostgresIdentity | undefined,
  observed: PostgresIdentity | undefined,
): boolean {
  return (
    expected !== undefined &&
    observed !== undefined &&
    observed.systemIdentifier === expected.systemIdentifier &&
    observed.oid === expected.oid
  );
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
  if (spec.secretRef === undefined) return build();
  return await withSecret(ctx, spec.secretRef, async (password) =>
    build(await scramSha256Verifier(password)),
  );
}

export const postgresRole = defineModel({
  name: "PostgresRole",
  spec: PostgresRoleSpecSchema,
  resolveSpec: async (ctx, spec): Promise<PreparedPostgresRoleSpec> => ({
    ...spec,
    ...(await resolvePostgresTarget(ctx, spec.ssh)),
  }),
  snapshotSpec: ({
    fingerprint: _fingerprint,
    podmanUser: _podmanUser,
    ...spec
  }) => spec,
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.secretRef]),

  refresh: {
    handler: async ({ ctx, spec }): Promise<PostgresRoleRefreshResult> => {
      const inspection = await inspectRole(ctx, spec);
      return {
        converged: roleMatches(spec, inspection.row),
        observed: observedRole(spec, inspection),
      };
    },
  },

  apply: {
    handler: async ({ ctx, spec }): Promise<PostgresRoleApplyResult> => {
      const { row: before } = await inspectRole(ctx, spec);
      // A password cannot be compared without exposing it. Re-apply its
      // verifier each time so a rotated value is converged.
      const changed =
        before === null ||
        !roleMatches(spec, before) ||
        spec.secretRef !== undefined;
      let createdIdentity: PostgresIdentity | undefined;
      if (before === null) {
        const sql = await roleSql(ctx, spec, true);
        // CREATE ROLE is transactional. Read its catalog OID before commit so
        // another session cannot replace it between creation and the probe.
        const result = await execPsql(
          ctx,
          spec,
          "postgres",
          `BEGIN;\n${sql}\n${roleQuery(spec.roleName)}\nCOMMIT;`,
          { tuplesOnly: true },
        );
        createdIdentity = roleIdentity(
          readPostgresCatalog(RoleCatalogSchema, result.stdout),
        );
      } else if (changed) {
        await execPsql(ctx, spec, "postgres", await roleSql(ctx, spec, false));
      }
      const { row: after } = await inspectRole(ctx, spec);
      if (after === null) {
        throw new Error(
          `PostgreSQL role ${spec.roleName} was not found after apply`,
        );
      }
      return {
        changed,
        roleName: after.roleName,
        ...(createdIdentity === undefined ? {} : { createdIdentity }),
      };
    },
  },
  ownership: {
    target: (spec) => postgresTarget(spec, spec.roleName),
    destroySpec: RoleDestroySpec,
    protect: ({ roleName }) => roleName === "postgres",
    check: async ({ ctx, spec, destroySpec }) => {
      const identity = roleIdentity(await inspectRole(ctx, spec));
      if (!sameIdentity(destroySpec.identity, identity)) {
        throw new TerminalError(
          `Cannot verify the bound PostgreSQL role ${destroySpec.roleName}; check the cluster and role OID before reconciling`,
        );
      }
    },
    bind: ({ spec, applied, refreshed, previous }) => {
      const identity =
        previous.kind === "owned"
          ? previous.destroySpec.identity
          : applied.createdIdentity;
      if (!identity || !sameIdentity(identity, refreshed.observed.identity)) {
        return { kind: "unknown" };
      }
      return {
        kind: "owned",
        destroySpec: {
          ssh: spec.ssh,
          containerName: spec.containerName,
          roleName: spec.roleName,
          identity,
        },
      };
    },
    destroy: async ({ spec }) => ({
      outcome: "blocked",
      reason: `Managed removal of PostgreSQL role ${spec.roleName} requires a reviewed allowDestroy migration for this binding and version`,
    }),
  },

  destroy: {
    args: DestroyArgsSchema,
    handler: async ({ ctx, spec, args }): Promise<{ destroyed: boolean }> => {
      if (!args.allowDestroy) {
        throw new TerminalError(
          `Destroying PostgreSQL role ${spec.roleName} requires allowDestroy=true`,
        );
      }
      if (spec.roleName === "postgres") {
        throw new TerminalError(
          "The bootstrap postgres role cannot be destroyed",
        );
      }
      const target = await resolvePostgresTarget(ctx, spec.ssh);
      await execPsql(
        ctx,
        { ...spec, ...target },
        "postgres",
        `DROP ROLE IF EXISTS ${pgIdent(spec.roleName)};`,
      );
      return { destroyed: true };
    },
  },
});
