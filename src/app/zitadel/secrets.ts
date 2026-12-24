import type { PodmanSecretResource } from "../../resource/podman/secret.ts";

/**
 * Podman secrets consumed by the Zitadel identity API container
 * (lab-27i): the master key and the first-instance admin password are
 * injected as env vars via `Secret=`; the PostgreSQL DSN stays on the
 * {{secret:}} file path — with the granular env form and no admin
 * section, start-from-init attempts a maintenance connection as the
 * default postgres user and fails. Values resolve from 1Password (`op
 * read`) locally inside the PodmanSecret apply step.
 */
export const masterKeySecret: PodmanSecretResource = {
  key: "zitadel-master-key",
  spec: {
    ssh: "athena",
    preventDestroy: true,
    opReference: "op://homelab/zitadel.master-key/password",
  },
};

export const adminPasswordSecret: PodmanSecretResource = {
  key: "zitadel-admin-password",
  spec: {
    ssh: "athena",
    preventDestroy: true,
    opReference: "op://homelab/zitadel.admin-password/password",
  },
};
