import type { PodmanSecretResource } from "../../resource/podman/secret.ts";

/**
 * Podman secret consumed by the shared PostgreSQL 16 quadlet (lab-27i):
 * the superuser password feeds POSTGRES_PASSWORD, which only matters at
 * initdb — on the initialized data dir it is inert, and rotation is owned
 * by the PostgresRole SCRAM path. Values resolve from 1Password (`op
 * read`) locally inside the PodmanSecret apply step.
 */
export const superuserSecret: PodmanSecretResource = {
  key: "postgres-superuser",
  spec: {
    ssh: "athena",
    preventDestroy: true,
    opReference: "op://homelab/postgres.superuser/password",
  },
};
