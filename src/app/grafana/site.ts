import type { CaddySiteResource } from "../../resource/caddy/site.ts";

export const site: CaddySiteResource = {
  key: "grafana",
  spec: {
    name: "grafana",
    tailnet: {
      host: "grafana.tail351aa.ts.net",
      upstreams: [{ name: "grafana", port: 3000 }],
    },
  },
};
