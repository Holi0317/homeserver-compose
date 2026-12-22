import type { PostgresRoleResource } from "../../resource/postgres/role.ts";

/**
 * Instance port of models/apps/zitadel/role.yaml — the Zitadel identity
 * server's PostgreSQL login role. The role already exists (live service);
 * apply converges its attributes and re-applies the SCRAM verifier each
 * run so a rotated 1Password value wins.
 */
export const role: PostgresRoleResource = {
  key: "zitadel.role",
  spec: {
    ssh: "athena",
    roleName: "zitadel",
    login: true,
    inherit: false,
    passwordOpReference: "op://homelab/postgres.zitadel.password/password",
  },
};
