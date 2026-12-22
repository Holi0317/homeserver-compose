import type { ZitadelOidcAppResource } from "../../resource/zitadel/oidc-app.ts";

/**
 * Instance port of models/apps/jellyfin/oidc-app.yaml. Confidential
 * Basic client: the SSO plugin authenticates to the token endpoint with
 * the client secret, which lives in 1Password under the credential item
 * swamp saved at app-creation time (see container.ts). Roles and user
 * info must travel inside the ID token for the plugin's Zitadel
 * template to read the project role map.
 */
export const oidcApp: ZitadelOidcAppResource = {
  key: "jellyfin.oidc-app",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    opReference: "op://homelab/zitadel.admin-service-key/password",
    project: "Jellyfin",
    name: "jellyfin",
    appType: "web",
    authMethod: "basic",
    // Provider name "zitadel" in the SSO plugin config must match this path.
    redirectUris: [
      "https://jellyfin.tail351aa.ts.net/sso/OID/redirect/zitadel",
    ],
    postLogoutUris: [],
    grantTypes: ["authorization_code"],
    responseTypes: ["code"],
    accessTokenType: "bearer",
    idTokenRoleAssertion: true,
    idTokenUserinfoAssertion: true,
    devMode: false,
  },
};
