import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/zitadel/data-dir.yaml — oneshot
 * preparation of the protected Zitadel bootstrap state (0700, root-owned)
 * that carries the login-client PAT shared between the API and Login UI.
 */
export const dataDir: SystemdUnitResource = {
  key: "zitadel-data-dir.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare protected Zitadel bootstrap state
RequiresMountsFor=/srv/persistent
Before=zitadel-api.service zitadel-login.service

[Service]
Type=oneshot
ExecStart=/usr/bin/install -d -o 0 -g 0 -m 0700 /srv/persistent/zitadel /srv/persistent/zitadel/bootstrap
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
