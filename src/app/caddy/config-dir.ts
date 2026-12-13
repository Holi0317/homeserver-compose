import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/caddy/config-dir.yaml — oneshot preparation
 * of the root-owned 0750 persistent caddy config directory.
 */
export const configDir: SystemdUnitResource = {
  key: "caddy-config-dir.service",
  spec: {
    ssh: "athena",
    sudo: true,
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare Caddy persistent configuration directory
RequiresMountsFor=/srv/persistent
Before=caddy.service

[Service]
Type=oneshot
ExecStart=/usr/bin/install -d -o 0 -g 1000 -m 0750 /srv/persistent/caddy/config
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
