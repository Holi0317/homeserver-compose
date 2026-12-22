import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/jellyfin/container.yaml, bound to the
 * observed OIDC client (the swamp model pulled the clientId from its
 * data store; here it comes from the jellyfin-oidc-app apply result).
 * The client secret resolves from the 1Password credential item swamp
 * saved when the OIDC app was created — its auto-generated name embeds
 * the Zitadel app id, so recreate-the-app rotations require updating
 * that item (interim {{secret:}} parity; podman-secret migration is
 * lab-27i). Apply matches the swamp allowRecreate: false — no forced
 * restart, the user-facing container is left to systemd.
 */
export function container(clientId: string): SystemdUnitResource {
  return {
    key: "jellyfin.container",
    spec: {
      ssh: "athena",
      enabled: true,
      state: "running",
      preventDestroy: true,
      secretReferences: {
        oidcClientSecret:
          "op://homelab/holi0317-zitadel-oidc-app-c2306758-6382-479a-a427-46e57eca51b7-apply-credential-credential-clientSecret/password",
      },
      content: `[Unit]
Description=Jellyfin media server (tailnet-only)
Wants=ingress-network.service metrics-network.service jellyfin-data-dir.service
After=ingress-network.service metrics-network.service jellyfin-data-dir.service
Requires=ingress-network.service metrics-network.service jellyfin-data-dir.service
RequiresMountsFor=/srv/persistent/jellyfin /srv/media

[Container]
Image=docker.io/jellyfin/jellyfin:12.1.20260915-010956
ContainerName=jellyfin
Network=ingress.network
# Joins the metrics plane so VictoriaMetrics can scrape this container
# by DNS name (same pattern as grafana and the node exporter).
Network=metrics.network
Volume=/srv/persistent/jellyfin/config:/config:Z
Volume=/srv/persistent/jellyfin/cache:/cache:Z
Volume=/var/tmp/jellyfin-transcodes:/transcodes:Z
# Read-only media from this app's owned namespace on the Storage Box;
# the container sees only /srv/media/jellyfin. No SELinux relabel on CIFS.
Volume=/srv/media/jellyfin:/media:ro
Environment=JELLYFIN_PublishedServerUrl=https://jellyfin.tail351aa.ts.net
# SSO plugin provider config (config-as-code; read once at server start).
# The env source owns the provider "zitadel" WHOLE — every field must be
# declared here or it falls back to its default.
Environment=JELLYFIN_SSO_CONFIG__OidConfigs__zitadel__OidEndpoint=https://auth.holi0317.net/.well-known/openid-configuration
Environment=JELLYFIN_SSO_CONFIG__OidConfigs__zitadel__OidClientId=${clientId}
Environment=JELLYFIN_SSO_CONFIG__OidConfigs__zitadel__OidSecret={{secret:oidcClientSecret}}
Environment=JELLYFIN_SSO_CONFIG__OidConfigs__zitadel__Enabled=true
Environment=JELLYFIN_SSO_CONFIG__OidConfigs__zitadel__EnableAuthorization=true
Environment=JELLYFIN_SSO_CONFIG__OidConfigs__zitadel__EnableAllFolders=true
Environment=JELLYFIN_SSO_CONFIG__OidConfigs__zitadel__RoleClaim=urn:zitadel:iam:org:project:roles
Environment=JELLYFIN_SSO_CONFIG__OidConfigs__zitadel__RoleClaimIsObjectMap=true
Environment=JELLYFIN_SSO_CONFIG__OidConfigs__zitadel__BaseUrlOverride=https://jellyfin.tail351aa.ts.net
Environment=JELLYFIN_SSO_CONFIG__OidConfigs__zitadel__Roles__0=access
Environment=JELLYFIN_SSO_CONFIG__OidConfigs__zitadel__AdminRoles__0=admin
# No PublishPort: reachable only through Caddy on the shared ingress network.
HealthCmd=curl -fsS http://127.0.0.1:8096/health
HealthInterval=30s
HealthTimeout=5s
HealthRetries=5
HealthStartPeriod=60s

[Service]
# Software-transcoding posture: athena has no GPU and shares 2 vCPU /
# 4 GB with the rest of the stack, so Jellyfin is capped at 1.5 cores and
# 2 GB. Expect at most one concurrent 1080p software transcode; direct
# play is the intended path.
MemoryMax=2G
CPUQuota=150%
Restart=always
RestartSec=5
TimeoutStartSec=900

[Install]
WantedBy=multi-user.target
`,
    },
  };
}
