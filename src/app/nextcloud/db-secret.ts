import type { PodmanSecretResource } from "../../resource/podman/secret.ts";

/**
 * Instance port of models/apps/nextcloud/db-secret.yaml — the nextcloud-db
 * Podman secret consumed by the not-yet-deployed Nextcloud container stack.
 * Object key = secret name on the remote host.
 */
export const dbSecret: PodmanSecretResource = {
  key: "nextcloud-db",
  spec: {
    ssh: "athena",
    opReference: "op://homelab/postgres.nextcloud.password/password",
  },
};
