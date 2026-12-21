import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/postgres/network.yaml — the dedicated bridge
 * network shared by PostgreSQL and its client containers (grafana).
 */
export const network: SystemdUnitResource = {
  key: "postgres.network",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Network]
Driver=bridge
Subnet=172.30.0.0/16
Gateway=172.30.0.1
Label=app=postgres
`,
  },
};
