import type { FileResource } from "../../resource/file.ts";

/** Port of models/apps/grafana/datasources.yaml. */
export const datasources: FileResource = {
  key: "/etc/grafana/provisioning/datasources/datasources.yaml",
  spec: {
    ssh: "athena",
    sudo: true,
    owner: "0",
    group: "0",
    mode: "0644",
    content: `apiVersion: 1

datasources:
  - name: VictoriaMetrics
    uid: victoriametrics
    type: prometheus
    access: proxy
    url: http://victoriametrics:8428
    isDefault: true

  - name: VictoriaLogs
    uid: victorialogs
    type: victoriametrics-logs-datasource
    access: proxy
    url: http://victorialogs:9428
`,
  },
};
