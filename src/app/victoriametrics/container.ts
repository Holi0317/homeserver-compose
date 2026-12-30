import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/victoriametrics/container.yaml — the
 * VictoriaMetrics single-node quadlet. Content lifted from the live
 * swamp-managed render; the workflow applies without restart, matching the
 * swamp apply's allowRecreate: false.
 */
export const container: SystemdUnitResource = {
  key: "victoriametrics.container",
  spec: {
    ssh: "athena",
    serviceUnit: "victoriametrics.service",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=VictoriaMetrics single-node metrics database
Wants=metrics-network.service victoriametrics-data-dir.service
After=metrics-network.service victoriametrics-data-dir.service
Requires=metrics-network.service victoriametrics-data-dir.service

[Container]
Image=docker.io/victoriametrics/victoria-metrics:v1.150.0
ContainerName=victoriametrics
User=65534:65534
Network=metrics.network
PublishPort=127.0.0.1:8428:8428
Volume=/var/lib/victoriametrics:/data:Z
Volume=/etc/victoriametrics/promscrape.yml:/etc/victoriametrics/promscrape.yml:ro,Z
Exec=-storageDataPath=/data -retentionPeriod=90d -memory.allowedPercent=25 -promscrape.config=/etc/victoriametrics/promscrape.yml
HealthCmd=wget -q --spider http://127.0.0.1:8428/health
HealthInterval=30s
HealthTimeout=5s
HealthRetries=5
HealthStartPeriod=15s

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
