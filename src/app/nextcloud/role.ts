import type { PostgresRoleResource } from "../../resource/postgres/role.ts";

/**
 * Instance port of models/apps/nextcloud/role.yaml — the Nextcloud
 * application's PostgreSQL login role. The role may already exist (created
 * by an earlier swamp apply); apply converges its attributes and re-applies
 * the SCRAM verifier each run so a rotated 1Password value wins.
 */
export const role: PostgresRoleResource = {
  key: "nextcloud.role",
  spec: {
    ssh: "athena",
    roleName: "nextcloud",
    login: true,
    inherit: false,
    passwordOpReference: "op://homelab/postgres.nextcloud.password/password",
  },
};
