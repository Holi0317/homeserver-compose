import type { PostgresDatabaseResource } from "../../resource/postgres/database.ts";

/** Instance port of models/apps/nextcloud/database.yaml. */
export const database: PostgresDatabaseResource = {
  key: "nextcloud.database",
  spec: {
    ssh: "athena",
    containerName: "postgres",
    database: "nextcloud",
    ownerRole: "nextcloud",
    encoding: "UTF8",
  },
};
