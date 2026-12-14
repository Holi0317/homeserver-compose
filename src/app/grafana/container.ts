import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/** Port of models/apps/grafana/container.yaml. */
export const container: SystemdUnitResource = {
  key: "grafana.container",
  spec: {
    ssh: "athena",
    sudo: true,
    enabled: true,
    state: "running",
    preventDestroy: true,
    secretReferences: {
      adminPassword: "op://homelab/grafana.admin-password/password",
      databasePassword: "op://homelab/grafana.db-password/password",
    },
    content: `[Unit]
Wants=metrics-network.service postgres-network.service ingress-network.service grafana-data-dir.service
After=metrics-network.service postgres.service ingress-network.service grafana-data-dir.service
Requires=metrics-network.service postgres.service ingress-network.service grafana-data-dir.service

[Container]
Image=docker.io/grafana/grafana:13.0.7
ContainerName=grafana
User=65534:65534
Network=metrics.network
Network=postgres.network
Network=ingress.network
PublishPort=127.0.0.1:3000:3000
Volume=/var/lib/grafana:/var/lib/grafana:Z
Volume=/etc/grafana/provisioning:/etc/grafana/provisioning:ro,Z
Volume=/etc/grafana/grafana.ini:/etc/grafana/grafana.ini:ro,Z
Volume=/etc/grafana/dashboards:/etc/grafana/dashboards:ro,Z
Environment=GF_SECURITY_ADMIN_USER=admin
Environment=GF_SECURITY_ADMIN_PASSWORD={{secret:adminPassword}}
Environment=GF_DATABASE_TYPE=postgres
Environment=GF_DATABASE_HOST=postgres:5432
Environment=GF_DATABASE_NAME=grafana
Environment=GF_DATABASE_USER=grafana
Environment=GF_DATABASE_PASSWORD={{secret:databasePassword}}
Environment=GF_AUTH_ANONYMOUS_ENABLED=false
Environment=GF_USERS_ALLOW_SIGN_UP=false
Environment=GF_ANALYTICS_REPORTING_ENABLED=false
Environment=GF_INSTALL_PLUGINS=victoriametrics-logs-datasource
HealthCmd=wget -q --spider http://127.0.0.1:3000/api/health
HealthInterval=30s
HealthTimeout=5s
HealthRetries=5
HealthStartPeriod=60s

[Service]
MemoryMax=1G
Restart=always
RestartSec=5
TimeoutStartSec=900

[Install]
WantedBy=multi-user.target
`,
  },
};
