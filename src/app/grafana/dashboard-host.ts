import type { FileResource } from "../../resource/file/service.ts";

/** Port of models/apps/grafana/dashboard-host.yaml (copy_file). */
export const dashboardHost: FileResource = {
  key: "/etc/grafana/dashboards/host-overview.json",
  spec: {
    ssh: "athena",
    owner: "0",
    group: "0",
    mode: "0644",
    sourcePath: "grafana/host-overview.json",
  },
};
