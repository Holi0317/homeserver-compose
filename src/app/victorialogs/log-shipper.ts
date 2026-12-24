import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/victorialogs/vector-container.yaml — the
 * Vector log shipper quadlet. The Wants=victorialogs-vector-config-dir
 * reference was dangling under swamp; the port's config-dir unit fills it.
 */
export const logShipper: SystemdUnitResource = {
  key: "log-shipper.container",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Vector log shipper (journald to VictoriaLogs)
Wants=metrics-network.service victorialogs-vector-config-dir.service
After=metrics-network.service
Requires=metrics-network.service

[Container]
Image=docker.io/timberio/vector:0.57.0-debian
ContainerName=log-shipper
User=0:0
Network=metrics.network
Volume=/etc/vector/vector.yml:/etc/vector/vector.yml:ro,Z
Volume=/var/log/journal:/var/log/journal:ro,Z
Volume=/run/log/journal:/run/log/journal:ro,Z
Volume=/etc/machine-id:/etc/machine-id:ro,Z
Exec=--config /etc/vector/vector.yml

[Service]
Restart=always
RestartSec=5
TimeoutStartSec=900

[Install]
WantedBy=multi-user.target
`,
  },
};
