import type { CaddyConfigSpec } from "../../resource/caddy/config.ts";

export const ingressConfig: CaddyConfigSpec = {
  ssh: "athena",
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
};
