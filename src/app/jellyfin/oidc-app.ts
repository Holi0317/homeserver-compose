import type { ZitadelOidcAppResource } from "../../resource/zitadel/oidc-app.ts";
import { oidcSecretRef } from "./oidc-secret.ts";

/**
 * Confidential Basic client. The SSO plugin authenticates to the token
 * endpoint with the client secret published to 1Password. The ID token
 * carries roles and user info for the plugin's project role map.
 */
export const oidcApp: ZitadelOidcAppResource = {
  key: "jellyfin.oidc-app",
  spec: {
    apiUrl: "https://auth.holi0317.net",
    secretRef: "zitadel/admin-service-key",
    project: "Jellyfin",
    name: "jellyfin",
    appType: "web",
    authMethod: "basic",
    clientSecretDestination: oidcSecretRef,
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
