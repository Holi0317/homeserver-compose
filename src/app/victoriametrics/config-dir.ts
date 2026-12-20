import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/victoriametrics/config-dir.yaml. The swamp
 * @adam/cfgmgmt/directory model becomes a oneshot unit (the repo convention
 * for directory prep, cf. caddy-config-dir); unit content stays out of the
 * swamp render so the two stacks converge the same remote directory.
 */
export const configDir: SystemdUnitResource = {
  key: "victoriametrics-config-dir.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare VictoriaMetrics configuration directory
Before=victoriametrics.service

[Service]
Type=oneshot
ExecStart=/usr/bin/install -d -o 0 -g 0 -m 0755 /etc/victoriametrics
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
