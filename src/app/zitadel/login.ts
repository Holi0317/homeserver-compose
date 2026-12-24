import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/zitadel/login.yaml — the Zitadel Login UI,
 * bound read-only to the bootstrap PAT provisioned by the API's
 * first-instance init. Apply matches the swamp allowRecreate: false.
 */
export const login: SystemdUnitResource = {
  key: "zitadel-login.container",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Zitadel Login UI
Wants=zitadel-network.service zitadel-api.service ingress-network.service
After=zitadel-network.service zitadel-api.service ingress-network.service
Requires=zitadel-network.service zitadel-api.service ingress-network.service
RequiresMountsFor=/srv/persistent/zitadel

[Container]
Image=ghcr.io/zitadel/zitadel-login:v4.16.0
ContainerName=zitadel-login
User=0
Network=zitadel.network
Network=ingress.network
Volume=/srv/persistent/zitadel/bootstrap:/zitadel/bootstrap:ro,Z
Environment=ZITADEL_API_URL=http://zitadel-api:8080
Environment=NEXT_PUBLIC_BASE_PATH=/ui/v2/login
Environment=ZITADEL_SERVICE_USER_TOKEN_FILE=/zitadel/bootstrap/login-client.pat
Environment=CUSTOM_REQUEST_HEADERS=Host:auth.holi0317.net,X-Forwarded-Proto:https
HealthCmd=/bin/sh -c 'node /app/healthcheck.mjs http://127.0.0.1:3000/ui/v2/login/healthy'
HealthInterval=10s
HealthTimeout=30s
HealthRetries=12
HealthStartPeriod=30s

[Service]
MemoryMax=512M
Restart=always
RestartSec=5
TimeoutStartSec=300

[Install]
WantedBy=multi-user.target
`,
  },
};
