import type { PostgresRoleResource } from "../../resource/postgres/role.ts";

/** Instance port of models/apps/grafana/role.yaml. */
export const role: PostgresRoleResource = {
  key: "grafana.role",
  spec: {
    ssh: "athena",
    roleName: "grafana",
    login: true,
    inherit: false,
    secretRef: "grafana.db-password",
  },
};
