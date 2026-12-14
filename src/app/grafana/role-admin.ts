import type { ZitadelRoleResource } from "../../resource/zitadel/role.ts";

/** Instance port of models/apps/grafana/role-admin.yaml. */
export const adminRole: ZitadelRoleResource = {
  key: "grafana.role.admin",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    opReference: "op://homelab/zitadel.admin-service-key/password",
    project: "Grafana",
    key: "admin",
    displayName: "Grafana Admin",
  },
};
