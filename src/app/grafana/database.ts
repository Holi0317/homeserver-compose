import type { PostgresDatabaseResource } from "../../resource/postgres/database.ts";

/** Instance port of models/apps/grafana/database.yaml. */
export const database: PostgresDatabaseResource = {
  key: "grafana.database",
  spec: {
    ssh: "athena",
    sudo: true,
    timeoutSeconds: 300,
    containerName: "postgres",
    database: "grafana",
    ownerRole: "grafana",
    encoding: "UTF8",
  },
};
