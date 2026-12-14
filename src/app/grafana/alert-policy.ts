import type { FileResource } from "../../resource/file.ts";

/** Port of models/apps/grafana/alert-policy.yaml. */
export const alertPolicy: FileResource = {
  key: "/etc/grafana/provisioning/alerting/policies.yaml",
  spec: {
    ssh: "athena",
    sudo: true,
    owner: "0",
    group: "0",
    mode: "0644",
    content: `apiVersion: 1

policies:
  - orgId: 1
    receiver: telegram
    group_by: [grafana_folder, alertname]
    group_wait: 30s
    group_interval: 5m
    repeat_interval: 4h
`,
  },
};
