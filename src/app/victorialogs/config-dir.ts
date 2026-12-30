import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/victorialogs/vector-config-dir.yaml. The
 * swamp @adam/cfgmgmt/directory model becomes a oneshot unit (wave 2b
 * mapping, cf. victoriametrics-config-dir). This also makes the log-shipper
 * quadlet's pre-existing Wants=victorialogs-vector-config-dir.service
 * reference real; swamp had left it dangling on a not-found unit.
 */
export const configDir: SystemdUnitResource = {
  key: "victorialogs-vector-config-dir.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare Vector log shipper configuration directory
Before=log-shipper.service

[Service]
Type=oneshot
ExecStart=/usr/bin/install -d -o 0 -g 0 -m 0755 /etc/vector
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
