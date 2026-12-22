import type { ZitadelRoleResource } from "../../resource/zitadel/role.ts";

/** Instance port of models/apps/jellyfin/role-admin.yaml. */
export const adminRole: ZitadelRoleResource = {
  key: "jellyfin.role.admin",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    opReference: "op://homelab/zitadel.admin-service-key/password",
    project: "Jellyfin",
    key: "admin",
    displayName: "Jellyfin Admin",
  },
};
