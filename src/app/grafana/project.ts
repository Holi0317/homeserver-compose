import type { ZitadelProjectResource } from "../../resource/zitadel/project.ts";

/** Instance port of models/apps/grafana/project.yaml. */
export const project: ZitadelProjectResource = {
  key: "grafana.project",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    opReference: "op://homelab/zitadel.admin-service-key/password",
    name: "Grafana",
    roleAssertion: true,
    roleCheck: true,
  },
};
