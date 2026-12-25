import type { FileResource } from "../../resource/file/service.ts";

/**
 * Instance port of models/apps/victorialogs/vector-config.yaml — the
 * journald-to-VictoriaLogs Vector pipeline. Backslashes are escaped for the
 * template literal; the port is byte-verified against the swamp model.
 */
export const vectorConfig: FileResource = {
  key: "/etc/vector/vector.yml",
  spec: {
    ssh: "athena",
    owner: "0",
    group: "0",
    mode: "0644",
    content: `# Ships host + container journald logs to VictoriaLogs.
api:
  enabled: true
  address: 127.0.0.1:8686

sources:
  journald:
    type: journald
transforms:
  clean:
    type: remap
    inputs:
      - journald
    source: |
      # Strip Go log-package timestamp prefixes; VL already has _time.
      .message = replace(string(.message) ?? "", r'^\\d{4}-\\d{2}-\\d{2} [\\d:.]+ [+-]\\d{4} UTC m=\\+[\\d.]+ ', "")
      # Collapse verbose podman event dumps into one short line.
      if exists(.PODMAN_EVENT) {
        event = string(.PODMAN_EVENT) ?? ""
        status = string(.PODMAN_HEALTH_STATUS) ?? ""
        who = string(.PODMAN_SYSTEMD_UNIT) ?? string(.CONTAINER_NAME) ?? ""
        .message = "podman " + event + " " + who + " " + status
      }

sinks:
  victorialogs:
    inputs:
      - clean
    type: elasticsearch
    endpoints:
      - http://victorialogs:9428/insert/elasticsearch/
    api_version: v8
    compression: gzip
    healthcheck:
      enabled: false
    query:
      _msg_field: message
      _time_field: timestamp
      _stream_fields: host,container_name
`,
  },
};
