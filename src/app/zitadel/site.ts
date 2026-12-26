import type { CaddySiteResource } from "../../resource/caddy/site.ts";

export const site: CaddySiteResource = {
  key: "zitadel",
  spec: {
    name: "zitadel",
    public: {
      host: "auth.holi0317.net",
      tls: "automatic",
      routes: [
        {
          path: "/ui/v2/login",
          upstreams: [{ name: "zitadel-login", port: 3000 }],
        },
        {
          path: "/",
          upstreams: [{ name: "zitadel-api", port: 8080, protocol: "h2c" }],
        },
      ],
    },
  },
};
