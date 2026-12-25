import type { ZitadelRoleResource } from "../../resource/zitadel/role.ts";

/** Instance port of models/apps/grafana/role-admin.yaml. */
export const adminRole: ZitadelRoleResource = {
  key: "grafana.role.admin",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    secretRef: "zitadel.admin-service-key",
    project: "Grafana",
    key: "admin",
    displayName: "Grafana Admin",
  },
};
