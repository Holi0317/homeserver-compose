import type { ZitadelProjectResource } from "../../resource/zitadel/project.ts";

/** Instance port of models/apps/grafana/project.yaml. */
export const project: ZitadelProjectResource = {
  key: "grafana.project",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    secretRef: "zitadel.admin-service-key",
    name: "Grafana",
    roleAssertion: true,
    roleCheck: true,
  },
};
