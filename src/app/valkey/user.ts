import type { ValkeyUserResource } from "../../resource/valkey/user.ts";

/**
 * Instance port of models/apps/valkey/user.yaml — converge the default ACL
 * user with the vault credential. The ACL already carries this value (the
 * swamp model applied it); apply re-converges the verifier each run so a
 * rotated 1Password value wins.
 */
export const user: ValkeyUserResource = {
  key: "valkey.user",
  spec: {
    ssh: "athena",
    userName: "default",
    passwordOpReference: "op://homelab/valkey.admin-password/password",
    adminPasswordOpReference: "op://homelab/valkey.admin-password/password",
  },
};
