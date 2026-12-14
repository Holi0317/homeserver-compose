import type { FileResource } from "../../resource/file.ts";

/** Port of models/apps/grafana/dashboard-provider.yaml. */
export const dashboardProvider: FileResource = {
  key: "/etc/grafana/provisioning/dashboards/provider.yml",
  spec: {
    ssh: "athena",
    sudo: true,
    owner: "0",
    group: "0",
    mode: "0644",
    content: `apiVersion: 1

providers:
  - name: default
    orgId: 1
    folder: ""
    type: file
    disableDeletion: false
    updateIntervalSeconds: 30
    allowUiUpdates: true
    options:
      path: /etc/grafana/dashboards
`,
  },
};
