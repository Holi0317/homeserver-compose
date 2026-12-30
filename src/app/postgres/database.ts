import type { PostgresDatabaseResource } from "../../resource/postgres/database.ts";

/**
 * Instance port of models/apps/postgres/database.yaml — adopt the default
 * bootstrap database (owner postgres, UTF8) under Restate management. The
 * PostgresDatabase kind refuses to destroy the "postgres" database.
 */
export const database: PostgresDatabaseResource = {
  key: "postgres.database",
  spec: {
    ssh: "athena",
    containerName: "postgres",
    database: "postgres",
    ownerRole: "postgres",
    encoding: "UTF8",
  },
};
