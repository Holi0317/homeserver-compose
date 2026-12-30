import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/victorialogs/container.yaml — the
 * VictoriaLogs single-node quadlet. Content lifted from the live
 * swamp-managed render; applied without restart, matching the swamp
 * apply's allowRecreate: false.
 */
export const container: SystemdUnitResource = {
  key: "victoria-logs.container",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=VictoriaLogs single-node log database
After=metrics-network.service victorialogs-data-dir.service
Requires=metrics-network.service victorialogs-data-dir.service

[Container]
Image=docker.io/victoriametrics/victoria-logs:v1.52.0
ContainerName=victorialogs
User=65534:65534
Network=metrics.network
PublishPort=127.0.0.1:9428:9428
Volume=/var/lib/victorialogs:/data:Z
Exec=-storageDataPath=/data -retentionPeriod=90d -memory.allowedPercent=25

[Service]
# Explicit resource ceiling; -memory.allowedPercent keeps the in-process
# cache budget below this systemd limit.
MemoryMax=1536M
Restart=always
RestartSec=5
TimeoutStartSec=900

[Install]
WantedBy=multi-user.target
`,
  },
};
