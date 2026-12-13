import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/httpbin/container.yaml — a stateless Quadlet
 * reachable only through Caddy on the shared ingress network.
 */
export const container: SystemdUnitResource = {
  key: "httpbin.container",
  spec: {
    ssh: "athena",
    sudo: true,
    enabled: true,
    state: "running",
    preventDestroy: false,
    content: `[Unit]
Description=httpbin test service on the tailnet
Wants=ingress-network.service
After=ingress-network.service
Requires=ingress-network.service

[Container]
Image=docker.io/mccutchen/go-httpbin:2.25.0
ContainerName=httpbin
Network=ingress.network
# No PublishPort: reachable only through Caddy on the shared ingress network.

# Scratch-based image: no shell/curl for a health probe.

[Service]
MemoryMax=128M
Restart=always
RestartSec=5
TimeoutStartSec=300

[Install]
WantedBy=multi-user.target
`,
  },
};
