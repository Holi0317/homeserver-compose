import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/** Instance port of models/apps/zitadel/network.yaml — the private
 * Zitadel container network. The postgres and ingress networks stay
 * AppPostgres / AppCaddy owned. */
export const network: SystemdUnitResource = {
  key: "zitadel.network",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Network]
Driver=bridge
Subnet=172.32.0.0/16
Gateway=172.32.0.1
Label=app=zitadel
`,
  },
};
