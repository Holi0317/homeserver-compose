import type { PostgresRoleResource } from "../../resource/postgres/role.ts";

/** Instance port of models/apps/grafana/role.yaml. */
export const role: PostgresRoleResource = {
  key: "grafana.role",
  spec: {
    ssh: "athena",
    sudo: true,
    roleName: "grafana",
    login: true,
    inherit: false,
    passwordOpReference: "op://homelab/grafana.db-password/password",
  },
};
