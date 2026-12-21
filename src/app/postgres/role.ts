import type { PostgresRoleResource } from "../../resource/postgres/role.ts";

/**
 * Instance port of models/apps/postgres/role.yaml — adopt the bootstrap
 * superuser role under Restate management. The role already exists (created
 * by the container's POSTGRES_USER init); apply converges its attributes and
 * re-applies the SCRAM verifier each run so a rotated 1Password value wins.
 */
export const role: PostgresRoleResource = {
  key: "postgres.role",
  spec: {
    ssh: "athena",
    roleName: "postgres",
    login: true,
    superuser: true,
    passwordOpReference: "op://homelab/postgres.superuser/password",
  },
};
