import type { FileResource } from "../../resource/file/service.ts";

/**
 * Instance port of models/apps/victoriametrics/scrape-config.yaml —
 * promscrape config for VictoriaMetrics self, node exporter, and jellyfin.
 * The jellyfin target stays absent (job down) until wave 4a deploys it,
 * matching the swamp-managed scrape state.
 */
export const scrapeConfig: FileResource = {
  key: "/etc/victoriametrics/promscrape.yml",
  spec: {
    ssh: "athena",
    owner: "0",
    group: "0",
    mode: "0644",
    content: `global:
  scrape_interval: 30s
  scrape_timeout: 10s

scrape_configs:
  - job_name: victoriametrics
    static_configs:
      - targets:
          - localhost:8428

  - job_name: node
    static_configs:
      - targets:
          - node-exporter:9100

  - job_name: jellyfin
    static_configs:
      - targets:
          - jellyfin:8096
`,
  },
};
