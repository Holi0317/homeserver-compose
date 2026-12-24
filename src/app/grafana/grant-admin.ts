import type { ZitadelGrantResource } from "../../resource/zitadel/grant.ts";

/** Instance port of models/apps/grafana/grant-admin.yaml. */
export const adminGrant: ZitadelGrantResource = {
  key: "grafana.grant.admin",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    opReference: "op://homelab/zitadel.admin-service-key/password",
    user: "hollis.wu",
    project: "Grafana",
    roleKeys: ["admin"],
  },
};
