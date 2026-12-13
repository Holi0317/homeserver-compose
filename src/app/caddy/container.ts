import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/caddy/container.yaml — the caddy quadlet
 * (public ingress container). Restart action is a process decision made in
 * the workflow, mirroring swamp's separate apply/restart methods.
 */
export const container: SystemdUnitResource = {
  key: "caddy.container",
  spec: {
    ssh: "athena",
    sudo: true,
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Caddy public ingress
Wants=ingress-network.service caddy-data-dir.service caddy-config-dir.service caddy-cloudflare-ddns-build.service
After=ingress-network.service caddy-data-dir.service caddy-config-dir.service caddy-cloudflare-ddns-build.service
Requires=ingress-network.service caddy-data-dir.service caddy-config-dir.service caddy-cloudflare-ddns-build.service
RequiresMountsFor=/srv/persistent/caddy

[Container]
Image=localhost/caddy-cloudflare-ddns:2.11.4
Secret=cloudflare-api-token,type=env,target=CLOUDFLARE_API_TOKEN
ContainerName=caddy
Network=ingress.network
PublishPort=80:80
PublishPort=443:443
PublishPort=127.0.0.1:18080:18080
PublishPort=127.0.0.1:18081:18081
Volume=/srv/persistent/caddy/data:/data:Z
Volume=/srv/persistent/caddy/config:/etc/caddy:ro,Z
Exec=caddy run --config /etc/caddy/caddy.json
HealthCmd=caddy validate --config /etc/caddy/caddy.json
HealthInterval=30s
HealthTimeout=5s
HealthRetries=5
HealthStartPeriod=10s

[Service]
ExecReload=/usr/bin/podman exec caddy caddy reload --config /etc/caddy/caddy.json
Restart=always
RestartSec=5
TimeoutStartSec=900

[Install]
WantedBy=multi-user.target
`,
  },
};
