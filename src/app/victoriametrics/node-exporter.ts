import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/victoriametrics/node-exporter.yaml — host
 * metrics exporter on the shared metrics network.
 */
export const nodeExporter: SystemdUnitResource = {
  key: "node-exporter.container",
  spec: {
    ssh: "athena",
    serviceUnit: "node-exporter.service",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prometheus node exporter for host metrics
Wants=metrics-network.service
After=metrics-network.service
Requires=metrics-network.service

[Container]
Image=quay.io/prometheus/node-exporter:v1.12.1
ContainerName=node-exporter
Network=metrics.network
Volume=/:/host:ro,rslave
Exec=--path.rootfs=/host
# Runs on the bridge network so VictoriaMetrics can scrape it by container
# DNS name; interface counters therefore reflect the netns, not the host.

[Service]
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
`,
  },
};
