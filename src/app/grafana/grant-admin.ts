import type { ZitadelGrantResource } from "../../resource/zitadel/grant.ts";

/** Instance port of models/apps/grafana/grant-admin.yaml. */
export const adminGrant: ZitadelGrantResource = {
  key: "grafana.grant.admin",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    secretRef: "zitadel.admin-service-key",
    user: "hollis.wu",
    project: "Grafana",
    roleKeys: ["admin"],
  },
};
