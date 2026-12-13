import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/caddy/data-dir.yaml — oneshot directory
 * preparation for the persistent caddy data/build mount.
 */
export const dataDir: SystemdUnitResource = {
  key: "caddy-data-dir.service",
  spec: {
    ssh: "athena",
    sudo: true,
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare Caddy persistent data directory
RequiresMountsFor=/srv/persistent
Before=caddy.service

[Service]
Type=oneshot
ExecStart=/usr/bin/install -d -o 1000 -g 1000 -m 0750 /srv/persistent/caddy/data
ExecStart=/usr/bin/install -d -o 0 -g 0 -m 0750 /srv/persistent/caddy/build
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
