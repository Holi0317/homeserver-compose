import type { PodmanSecretResource } from "../../resource/podman/secret.ts";

export const oidcSecretRef = "jellyfin/oidc-client-secret";

/** Podman secret consumed by the Jellyfin SSO plugin. */
export const oidcSecret: PodmanSecretResource = {
  key: "jellyfin-oidc-client-secret",
  spec: {
    ssh: "athena",
    preventDestroy: true,
    secretRef: oidcSecretRef,
  },
};
