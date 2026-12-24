import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/victoriametrics/data-dir.yaml — oneshot
 * preparation of the local NVMe VictoriaMetrics data directory.
 */
export const dataDir: SystemdUnitResource = {
  key: "victoriametrics-data-dir.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare VictoriaMetrics data directory (NVMe)
Before=victoriametrics.service

[Service]
Type=oneshot
# Metrics storage lives on the local NVMe root filesystem per the master
# plan; it is heavy-write, latency-sensitive, and acceptable to lose.
ExecStart=/usr/bin/install -d -o 65534 -g 65534 -m 0750 /var/lib/victoriametrics
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
