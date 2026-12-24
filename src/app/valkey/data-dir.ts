import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/valkey/data-dir.yaml — oneshot preparation
 * of the persistent Valkey data directory (uid/gid 999:1000, the valkey
 * container user) and bootstrap of the ACL file with the default user's
 * password hash. The admin password is resolved from 1Password into the
 * unit's environment at write time and never journaled.
 */
export const dataDir: SystemdUnitResource = {
  key: "valkey-data-dir.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    secretReferences: {
      adminPassword: "op://homelab/valkey.admin-password/password",
    },
    content: `[Unit]
Description=Prepare Valkey persistent data directory
RequiresMountsFor=/srv/persistent
Before=valkey.service

[Service]
Type=oneshot
Environment=VALKEY_ADMIN_PASSWORD={{secret:adminPassword}}
ExecStart=/usr/bin/install -d -o 999 -g 1000 -m 0750 /srv/persistent/valkey/data
ExecStart=/bin/sh -c 'if [ ! -e /srv/persistent/valkey/data/users.acl ]; then hash=$(printf %%s "$VALKEY_ADMIN_PASSWORD" | sha256sum | cut -d" " -f1); printf "user default on #%%s ~* &* +@all\\n" "$hash" > /srv/persistent/valkey/data/users.acl; fi; chown 999:1000 /srv/persistent/valkey/data/users.acl; chmod 600 /srv/persistent/valkey/data/users.acl'
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
