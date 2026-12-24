import type { ZitadelProjectResource } from "../../resource/zitadel/project.ts";

/** Instance port of models/apps/jellyfin/project.yaml. */
export const project: ZitadelProjectResource = {
  key: "jellyfin.project",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    opReference: "op://homelab/zitadel.admin-service-key/password",
    name: "Jellyfin",
    roleAssertion: true,
    roleCheck: true,
  },
};
