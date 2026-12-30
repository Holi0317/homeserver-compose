import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel } from "../../runtime/model.ts";
import {
  execPsql,
  parsePgBoolean,
  pgIdent,
  pgLiteral,
  postgresCatalogQuery,
  PostgresCatalogSchema,
  type PostgresIdentity,
  PostgresOid,
  postgresTarget,
  PostgresTargetSpecSchema,
  readPostgresCatalog,
  type ResolvedPostgresTarget,
  resolvePostgresTarget,
} from "./_lib.ts";

const NameSchema = z
  .string()
  .min(1)
  .max(63)
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]*$/,
    "PostgreSQL names must contain only letters, digits, and underscores",
  );

export const PostgresDatabaseSpecSchema = z.strictObject({
  ...PostgresTargetSpecSchema.shape,
  database: NameSchema,
  ownerRole: NameSchema,
  encoding: z.string().min(1).default("UTF8"),
});

export type PostgresDatabaseSpec = z.input<typeof PostgresDatabaseSpecSchema>;
type ResolvedPostgresDatabaseSpec = z.output<typeof PostgresDatabaseSpecSchema>;
type PreparedPostgresDatabaseSpec = ResolvedPostgresDatabaseSpec &
  ResolvedPostgresTarget;

export interface PostgresDatabaseObserved {
  exists: boolean;
  database: string;
  ownerRole?: string;
  encoding?: string;
  identity?: PostgresIdentity;
}

export interface PostgresDatabaseRefreshResult {
  converged: boolean;
  observed: PostgresDatabaseObserved;
}

export interface PostgresDatabaseApplyResult {
  changed: boolean;
  database: string;
  ownerRole: string;
  encoding: string;
}

export interface PostgresDatabaseResource {
  key: string;
  spec: PostgresDatabaseSpec;
}

const DatabaseCatalogSchema = PostgresCatalogSchema.extend({
  row: z
    .strictObject({
      database: z.string(),
      ownerRole: z.string(),
      encoding: z.string(),
      oid: PostgresOid,
    })
    .nullable(),
});
type DatabaseInspection = z.output<typeof DatabaseCatalogSchema>;
type DatabaseRow = NonNullable<DatabaseInspection["row"]>;

const DestroyArgsSchema = z.strictObject({
  allowDestroy: z.boolean().default(false),
});

function databaseQuery(database: string): string {
  return postgresCatalogQuery(`
    SELECT datname AS database, pg_catalog.pg_get_userbyid(datdba) AS "ownerRole",
      pg_catalog.pg_encoding_to_char(encoding) AS encoding, oid::text AS oid
    FROM pg_catalog.pg_database WHERE datname = ${pgLiteral(database)}
  `);
}

async function inspectDatabase(
  ctx: Parameters<typeof execPsql>[0],
  spec: PreparedPostgresDatabaseSpec,
): Promise<DatabaseInspection> {
  const result = await execPsql(
    ctx,
    spec,
    "postgres",
    databaseQuery(spec.database),
    {
      tuplesOnly: true,
    },
  );
  return readPostgresCatalog(DatabaseCatalogSchema, result.stdout);
}

function observedDatabase(
  spec: ResolvedPostgresDatabaseSpec,
  { row, systemIdentifier }: DatabaseInspection,
): PostgresDatabaseObserved {
  return {
    exists: row !== null,
    database: spec.database,
    ...(row === null
      ? {}
      : { ownerRole: row.ownerRole, encoding: row.encoding }),
    ...(row && systemIdentifier
      ? { identity: { systemIdentifier, oid: row.oid } }
      : {}),
  };
}

function databaseMatches(
  spec: ResolvedPostgresDatabaseSpec,
  row: DatabaseRow | null,
): row is DatabaseRow {
  return (
    row !== null &&
    row.ownerRole === spec.ownerRole &&
    row.encoding === spec.encoding
  );
}

async function assertOwnerRole(
  ctx: Parameters<typeof execPsql>[0],
  spec: PreparedPostgresDatabaseSpec,
): Promise<void> {
  const result = await execPsql(
    ctx,
    spec,
    "postgres",
    `SELECT rolcanlogin::text FROM pg_catalog.pg_roles WHERE rolname = ${pgLiteral(spec.ownerRole)};`,
    { tuplesOnly: true },
  );
  const row = result.stdout.trim();
  if (!row) {
    throw new TerminalError(
      `Database owner role ${spec.ownerRole} does not exist; apply the role model first`,
    );
  }
  if (!parsePgBoolean(row)) {
    throw new TerminalError(
      `Database owner role ${spec.ownerRole} must have LOGIN enabled`,
    );
  }
}

function createDatabaseSql(spec: ResolvedPostgresDatabaseSpec): string {
  return `CREATE DATABASE ${pgIdent(spec.database)} WITH OWNER ${pgIdent(spec.ownerRole)} ENCODING ${pgLiteral(spec.encoding)} TEMPLATE template0;`;
}

export const postgresDatabase = defineModel({
  name: "PostgresDatabase",
  spec: PostgresDatabaseSpecSchema,
  resolveSpec: async (ctx, spec): Promise<PreparedPostgresDatabaseSpec> => ({
    ...spec,
    ...(await resolvePostgresTarget(ctx, spec.ssh)),
  }),
  snapshotSpec: ({
    fingerprint: _fingerprint,
    podmanUser: _podmanUser,
    ...spec
  }) => spec,

  refresh: {
    handler: async ({ ctx, spec }): Promise<PostgresDatabaseRefreshResult> => {
      const inspection = await inspectDatabase(ctx, spec);
      return {
        converged: databaseMatches(spec, inspection.row),
        observed: observedDatabase(spec, inspection),
      };
    },
  },

  apply: {
    handler: async ({ ctx, spec }): Promise<PostgresDatabaseApplyResult> => {
      await assertOwnerRole(ctx, spec);
      const { row: before } = await inspectDatabase(ctx, spec);
      let changed = false;
      if (before === null) {
        await execPsql(ctx, spec, "postgres", createDatabaseSql(spec));
        changed = true;
      } else {
        if (before.encoding !== spec.encoding) {
          throw new TerminalError(
            `Database ${spec.database} has encoding ${before.encoding}; desired encoding ${spec.encoding} cannot be changed in place`,
          );
        }
        if (before.ownerRole !== spec.ownerRole) {
          await execPsql(
            ctx,
            spec,
            spec.database,
            `REASSIGN OWNED BY ${pgIdent(before.ownerRole)} TO ${pgIdent(spec.ownerRole)};`,
          );
          await execPsql(
            ctx,
            spec,
            "postgres",
            `ALTER DATABASE ${pgIdent(spec.database)} OWNER TO ${pgIdent(spec.ownerRole)};`,
          );
          changed = true;
        }
      }
      const { row: after } = await inspectDatabase(ctx, spec);
      if (after === null) {
        throw new Error(
          `PostgreSQL database ${spec.database} was not found after apply`,
        );
      }
      return {
        changed,
        database: after.database,
        ownerRole: after.ownerRole,
        encoding: after.encoding,
      };
    },
  },
  ownership: {
    target: (spec) => postgresTarget(spec, spec.database),
    destroySpec: z.never(),
    protect: ({ database }) => database === "postgres",
    // CREATE DATABASE cannot run inside a transaction and returns no catalog
    // ID. A following probe can observe an OID, but cannot tie it to creation.
    // Do not adopt a name or a post-create observation as removal authority.
    bind: () => ({ kind: "unknown" }),
  },

  destroy: {
    args: DestroyArgsSchema,
    handler: async ({ ctx, spec, args }): Promise<{ destroyed: boolean }> => {
      if (!args.allowDestroy) {
        throw new TerminalError(
          `Destroying PostgreSQL database ${spec.database} requires allowDestroy=true`,
        );
      }
      if (spec.database === "postgres") {
        throw new TerminalError(
          "The bootstrap postgres database cannot be destroyed",
        );
      }
      const target = await resolvePostgresTarget(ctx, spec.ssh);
      await execPsql(
        ctx,
        { ...spec, ...target },
        "postgres",
        `DROP DATABASE IF EXISTS ${pgIdent(spec.database)};`,
      );
      return { destroyed: true };
    },
  },
});
