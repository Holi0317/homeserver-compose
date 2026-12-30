import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/postgres/data-dir.yaml — oneshot preparation
 * of the persistent PostgreSQL 16 data directory (uid/gid 70, the postgres
 * container user) on /srv/persistent.
 */
export const dataDir: SystemdUnitResource = {
  key: "postgres-data-dir.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare PostgreSQL data directory
RequiresMountsFor=/srv/persistent
Before=postgres.service

[Service]
Type=oneshot
ExecStart=/usr/bin/install -d -o 70 -g 70 -m 0750 /srv/persistent/postgres/16
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
