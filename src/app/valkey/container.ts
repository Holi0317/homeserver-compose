import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/valkey/container.yaml — the shared Valkey
 * cache quadlet. The admin password in the healthcheck command is resolved
 * from 1Password at write time and never journaled. Apply matches the swamp
 * allowRecreate: false: no forced restart, so the baked-in healthcheck of
 * the running container is untouched and convergence is left to systemd.
 */
export const container: SystemdUnitResource = {
  key: "valkey.container",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    secretReferences: {
      adminPassword: "op://homelab/valkey.admin-password/password",
    },
    content: `[Unit]
Description=Shared Valkey cache
Wants=valkey-network.service
After=valkey-network.service valkey-data-dir.service
Requires=valkey-data-dir.service
RequiresMountsFor=/srv/persistent/valkey

[Container]
Image=docker.io/valkey/valkey:9.1.2-alpine
ContainerName=valkey
User=999:1000
Volume=/srv/persistent/valkey/data:/data:Z
Network=valkey.network
HealthCmd=valkey-cli --no-auth-warning -a {{secret:adminPassword}} ping
Exec=--dir /data --appendonly yes --appendfsync everysec --save 900 1 --maxmemory 512mb --maxmemory-policy allkeys-lru --aclfile /data/users.acl --unixsocket /data/valkey.sock --unixsocketperm 700
HealthTimeout=5s
HealthRetries=5
HealthStartPeriod=15s

[Service]
MemoryMax=768M
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`,
  },
};
