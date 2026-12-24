import type { PodmanSecretResource } from "../../resource/podman/secret.ts";

/**
 * Podman secret consumed by the Jellyfin SSO plugin config (lab-27i):
 * the OIDC client secret resolves from the 1Password credential item
 * saved when the Zitadel OIDC app was created — its auto-generated name
 * embeds the Zitadel app id, so recreate-the-app rotations require
 * updating that item. Values resolve from 1Password (`op read`) locally
 * inside the PodmanSecret apply step.
 */
export const oidcSecret: PodmanSecretResource = {
  key: "jellyfin-oidc-client-secret",
  spec: {
    ssh: "athena",
    preventDestroy: true,
    opReference:
      "op://homelab/holi0317-zitadel-oidc-app-c2306758-6382-479a-a427-46e57eca51b7-apply-credential-credential-clientSecret/password",
  },
};
