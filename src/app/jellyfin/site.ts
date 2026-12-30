import type { CaddySiteResource } from "../../resource/caddy/site.ts";

export const site: CaddySiteResource = {
  key: "jellyfin",
  spec: {
    name: "jellyfin",
    tailnet: {
      host: "jellyfin.tail351aa.ts.net",
      upstreams: [{ name: "jellyfin", port: 8096 }],
    },
  },
};
