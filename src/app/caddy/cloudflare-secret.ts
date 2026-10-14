import type { PodmanSecretResource } from "../../resource/podman/secret.ts";

/**
 * Instance port of models/apps/caddy/cloudflare-secret.yaml — the podman
 * secret consumed inside the caddy config validate step and mounted into
 * the container for dynamic DNS. Value source is 1Password (`op read`),
 * resolved locally inside the consuming apply step.
 */
export const cloudflareSecret: PodmanSecretResource = {
  key: "cloudflare-api-token",
  spec: {
    ssh: "athena",
    sudo: true,
    preventDestroy: true,
    opReference: "op://homelab/cloudflare.api-token/password",
  },
};
