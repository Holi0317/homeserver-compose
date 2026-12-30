import type { PostgresDatabaseResource } from "../../resource/postgres/database.ts";

/** Instance port of models/apps/zitadel/database.yaml. */
export const database: PostgresDatabaseResource = {
  key: "zitadel.database",
  spec: {
    ssh: "athena",
    containerName: "postgres",
    database: "zitadel",
    ownerRole: "zitadel",
    encoding: "UTF8",
  },
};
