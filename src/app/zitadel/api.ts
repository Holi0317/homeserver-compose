import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/zitadel/api.yaml — the Zitadel identity API.
 * The master key and first-instance admin password are injected as env
 * vars via podman secrets (lab-27i) — rendered content is never
 * journaled. The PostgreSQL DSN stays on the {{secret:}} file path
 * (lab-27i sanctioned fallback): with granular DB env vars and no admin
 * section, start-from-init attempts a maintenance connection as the
 * default postgres user and fails SASL auth; the DSN form skips that
 * step. Apply matches the swamp allowRecreate: false — no forced
 * restart, the identity provider is left to systemd.
 */
export const api: SystemdUnitResource = {
  key: "zitadel-api.container",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    secretReferences: {
      postgresPassword: "op://homelab/postgres.zitadel.password/password",
    },
    content: `[Unit]
Description=Zitadel identity API
Wants=zitadel-network.service postgres.service zitadel-data-dir.service ingress-network.service
After=zitadel-network.service postgres.service zitadel-data-dir.service ingress-network.service
Requires=zitadel-network.service postgres.service zitadel-data-dir.service ingress-network.service
RequiresMountsFor=/srv/persistent/zitadel

[Container]
Image=ghcr.io/zitadel/zitadel:v4.16.0
ContainerName=zitadel-api
User=0
Network=zitadel.network
Network=postgres.network
Network=ingress.network
Volume=/srv/persistent/zitadel/bootstrap:/zitadel/bootstrap:Z
Secret=zitadel-master-key,type=env,target=ZITADEL_MASTERKEY
Secret=zitadel-admin-password,type=env,target=ZITADEL_FIRSTINSTANCE_ORG_HUMAN_PASSWORD
Exec=start-from-init --masterkeyFromEnv
Environment=ZITADEL_PORT=8080
Environment=ZITADEL_EXTERNALDOMAIN=auth.holi0317.net
Environment=ZITADEL_EXTERNALPORT=443
Environment=ZITADEL_EXTERNALSECURE=true
Environment=ZITADEL_TLS_ENABLED=false
Environment=ZITADEL_DATABASE_POSTGRES_DSN=postgresql://zitadel:{{secret:postgresPassword}}@postgres:5432/zitadel?sslmode=disable
Environment=ZITADEL_FIRSTINSTANCE_ORG_HUMAN_USERNAME=zitadel-admin
Environment=ZITADEL_FIRSTINSTANCE_ORG_HUMAN_FIRSTNAME=ZITADEL
Environment=ZITADEL_FIRSTINSTANCE_ORG_HUMAN_LASTNAME=Admin
Environment=ZITADEL_FIRSTINSTANCE_ORG_HUMAN_EMAIL_ADDRESS=admin@holi0317.net
Environment=ZITADEL_FIRSTINSTANCE_ORG_HUMAN_PASSWORDCHANGEREQUIRED=false
Environment=ZITADEL_FIRSTINSTANCE_LOGINCLIENTPATPATH=/zitadel/bootstrap/login-client.pat
Environment=ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_MACHINE_USERNAME=login-client
Environment=ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_MACHINE_NAME=Zitadel Login Client
Environment=ZITADEL_FIRSTINSTANCE_ORG_LOGINCLIENT_PAT_EXPIRATIONDATE=2099-01-01T00:00:00Z
Environment=ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_REQUIRED=true
Environment=ZITADEL_DEFAULTINSTANCE_FEATURES_LOGINV2_BASEURI=https://auth.holi0317.net/ui/v2/login/
Environment=ZITADEL_OIDC_DEFAULTLOGINURLV2=https://auth.holi0317.net/ui/v2/login/login?authRequest=
Environment=ZITADEL_OIDC_DEFAULTLOGOUTURLV2=https://auth.holi0317.net/ui/v2/login/logout?post_logout_redirect=
Environment=ZITADEL_SAML_DEFAULTLOGINURLV2=https://auth.holi0317.net/ui/v2/login/login?samlRequest=
Environment=ZITADEL_LOGSTORE_ACCESS_STDOUT_ENABLED=true
# Single-replica Zitadel: in-process cache for instance/org lookups.
# Valkey distributed cache was evaluated and rejected (no consistency
# benefit for one replica; memory is faster) - decision on lab-vep.2.
Environment=ZITADEL_CACHES_CONNECTORS_MEMORY_ENABLED=true
Environment=ZITADEL_CACHES_INSTANCE_CONNECTOR=memory
Environment=ZITADEL_CACHES_ORGANIZATION_CONNECTOR=memory
# The v4 image is distroless and Quadlet HealthCmd uses /bin/sh -c;
# readiness is verified through the public API and console smoke checks.
HealthCmd=none

[Service]
MemoryMax=1536M
Restart=always
RestartSec=5
TimeoutStartSec=900

ExecStartPost=/bin/sh -c 'i=0; while [ "$i" -lt 60 ]; do if [ -f /srv/persistent/zitadel/bootstrap/login-client.pat ]; then chmod 0600 /srv/persistent/zitadel/bootstrap/login-client.pat; exit 0; fi; i=$((i + 1)); sleep 1; done; exit 1'
[Install]
WantedBy=multi-user.target
`,
  },
};
