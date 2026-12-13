import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/caddy/network.yaml — podman ingress network
 * quadlet. Content lifted from the live swamp-managed render.
 */
export const network: SystemdUnitResource = {
  key: "ingress.network",
  spec: {
    ssh: "athena",
    serviceUnit: "ingress-network.service",
    sudo: true,
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Network]
Driver=bridge
IPv6=true
Subnet=172.31.0.0/16
Gateway=172.31.0.1
Label=app=ingress
`,
  },
};
