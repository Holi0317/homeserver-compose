import { describe, expect, it } from "vitest";
import {
  desiredOidcWire,
  observedOidcWire,
  oidcDrift,
  ZitadelOidcAppSpecSchema,
} from "./oidc-app.ts";

/** A resolved confidential-Basic client shaped like the jellyfin instance. */
function basicSpec() {
  return ZitadelOidcAppSpecSchema.parse({
    apiUrl: "https://auth.example.net",
    secretRef: "zitadel.admin-service-key",
    project: "Example",
    name: "example",
    appType: "web",
    authMethod: "basic",
    redirectUris: ["https://example.net/callback"],
    postLogoutUris: [],
    grantTypes: ["authorization_code"],
    responseTypes: ["code"],
    accessTokenType: "bearer",
    idTokenRoleAssertion: true,
    idTokenUserinfoAssertion: true,
    devMode: false,
  });
}

/** A live Basic app's oidcConfig: Zitadel's OIDCAuthMethodType has BASIC = 0,
 * so the management API omits authMethodType — and every other zero-value
 * field — for such apps.
 */
function basicObserved() {
  return observedOidcWire({
    redirectUris: ["https://example.net/callback"],
    responseTypes: ["OIDC_RESPONSE_TYPE_CODE"],
    grantTypes: ["OIDC_GRANT_TYPE_AUTHORIZATION_CODE"],
    idTokenRoleAssertion: true,
    idTokenUserinfoAssertion: true,
  });
}

describe("observedOidcWire", () => {
  it("normalizes a proto3 zero-value Basic app whose response omits every zero field", () => {
    const wire = basicObserved();
    expect(wire.authMethodType).toBe("OIDC_AUTH_METHOD_TYPE_BASIC");
    expect(wire.appType).toBe("OIDC_APP_TYPE_WEB");
    expect(wire.accessTokenType).toBe("OIDC_TOKEN_TYPE_BEARER");
  });

  it("keeps a non-zero auth method from the response", () => {
    const wire = observedOidcWire({
      authMethodType: "OIDC_AUTH_METHOD_TYPE_NONE",
    });
    expect(wire.authMethodType).toBe("OIDC_AUTH_METHOD_TYPE_NONE");
  });
});

describe("oidcDrift", () => {
  it("reports no drift for a live Basic app that omits zero-value fields", () => {
    expect(oidcDrift(desiredOidcWire(basicSpec()), basicObserved())).toEqual(
      [],
    );
  });

  it("still flags a real auth-method change", () => {
    const observed = observedOidcWire({
      authMethodType: "OIDC_AUTH_METHOD_TYPE_NONE",
    });
    expect(oidcDrift(desiredOidcWire(basicSpec()), observed)).toContain(
      "authMethodType",
    );
  });
});
