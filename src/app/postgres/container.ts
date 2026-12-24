import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/postgres/container.yaml — the shared
 * PostgreSQL 16 quadlet. The superuser password is resolved from 1Password
 * into the POSTGRES_PASSWORD environment at write time and never journaled.
 * Apply matches the swamp allowRecreate: false: no forced restart, leaving
 * container convergence to systemd (clients such as grafana depend on this
 * database staying up).
 */
export const container: SystemdUnitResource = {
  key: "postgres.container",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    secretReferences: {
      superuserPassword: "op://homelab/postgres.superuser/password",
    },
    content: `[Unit]
Description=Postgres 16
Wants=postgres-network.service
After=postgres-network.service postgres-data-dir.service
Requires=postgres-data-dir.service
RequiresMountsFor=/srv/persistent/postgres/16

[Container]
Image=docker.io/library/postgres:16-alpine
ContainerName=postgres
User=70:70
Environment=POSTGRES_USER=postgres
Environment=POSTGRES_DB=postgres
Environment=POSTGRES_PASSWORD={{secret:superuserPassword}}
Environment=POSTGRES_HOST_AUTH_METHOD=scram-sha-256
Environment=POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --encoding=UTF8 --locale=en_US.UTF8
Volume=/srv/persistent/postgres/16:/var/lib/postgresql/data:Z
PublishPort=127.0.0.1:5432:5432
Network=postgres.network
HealthCmd=pg_isready -U postgres
HealthInterval=10s
HealthTimeout=5s
HealthRetries=5
HealthStartPeriod=30s

[Service]
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`,
  },
};
