import { readFileSync } from "node:fs";
import type { FileResource } from "../../resource/file.ts";

/** Port of models/apps/grafana/dashboard-host.yaml (copy_file). */
export const dashboardHost: FileResource = {
  key: "/etc/grafana/dashboards/host-overview.json",
  spec: {
    ssh: "athena",
    sudo: true,
    owner: "0",
    group: "0",
    mode: "0644",
    content: readFileSync(
      new URL("../../../files/grafana/host-overview.json", import.meta.url),
      "utf8",
    ),
  },
};
