import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/victoriametrics/network.yaml — shared metrics
 * container network for VictoriaMetrics and node exporter.
 */
export const network: SystemdUnitResource = {
  key: "metrics.network",
  spec: {
    ssh: "athena",
    serviceUnit: "metrics-network.service",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Network]
Driver=bridge
Subnet=172.29.0.0/16
Gateway=172.29.0.1
Label=app=metrics
`,
  },
};
