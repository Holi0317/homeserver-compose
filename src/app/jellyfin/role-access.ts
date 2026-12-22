import type { ZitadelRoleResource } from "../../resource/zitadel/role.ts";

/** Instance port of models/apps/jellyfin/role-access.yaml. */
export const accessRole: ZitadelRoleResource = {
  key: "jellyfin.role.access",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    opReference: "op://homelab/zitadel.admin-service-key/password",
    project: "Jellyfin",
    key: "access",
    displayName: "Jellyfin Access",
  },
};
