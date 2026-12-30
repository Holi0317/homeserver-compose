import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/** Instance port of models/apps/valkey/network.yaml — the private bridge
 * network for the shared Valkey cache. */
export const network: SystemdUnitResource = {
  key: "valkey.network",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Network]
Driver=bridge
Subnet=172.33.0.0/16
Gateway=172.33.0.1
`,
  },
};
