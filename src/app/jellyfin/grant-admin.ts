import type { ZitadelGrantResource } from "../../resource/zitadel/grant.ts";

/**
 * Instance port of models/apps/jellyfin/grant-admin.yaml. Both roles:
 * admin gates the Jellyfin administrator surface, access is the login
 * gate for everyone (AdminRoles does not bypass the Roles check).
 */
export const adminGrant: ZitadelGrantResource = {
  key: "jellyfin.grant.admin",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    opReference: "op://homelab/zitadel.admin-service-key/password",
    user: "hollis.wu",
    project: "Jellyfin",
    roleKeys: ["admin", "access"],
  },
};
