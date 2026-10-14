import type { CaddyConfigResource } from "../../resource/caddy/config.ts";

/**
 * Instance port of models/apps/caddy/config.yaml — the declared inventory
 * (public + tailnet sites), dynamic DNS config, and the convergence
 * parameters previously spread across swamp GlobalArguments.
 */
export const ingressConfig: CaddyConfigResource = {
  key: "ingress",
  spec: {
    ssh: "athena",
    sudo: true,
    inventory: {
      sites: [
        {
          name: "zitadel",
          enabled: true,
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
                upstreams: [
                  { name: "zitadel-api", port: 8080, protocol: "h2c" },
                ],
              },
            ],
          },
        },
        {
          name: "grafana",
          enabled: true,
          tailnet: {
            host: "grafana.tail351aa.ts.net",
            upstreams: [{ name: "grafana", port: 3000 }],
          },
        },
        {
          name: "jellyfin",
          enabled: true,
          tailnet: {
            host: "jellyfin.tail351aa.ts.net",
            upstreams: [{ name: "jellyfin", port: 8096 }],
          },
        },
        {
          name: "httpbin",
          enabled: true,
          tailnet: {
            host: "httpbin.tail351aa.ts.net",
            upstreams: [{ name: "httpbin", port: 8080 }],
          },
        },
      ],
    },
    dynamicDns: {
      tokenEnv: "CLOUDFLARE_API_TOKEN",
      domains: { "holi0317.net": ["auth.holi0317.net"] },
      checkInterval: "5m",
      ttl: "auto",
      versions: { ipv4: true, ipv6: true },
    },
    configDirectory: "/srv/persistent/caddy/config",
    caddyImage: "localhost/caddy-cloudflare-ddns:2.11.4",
    serviceName: "caddy.service",
  },
};
