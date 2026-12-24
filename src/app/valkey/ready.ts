import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/valkey/ready.yaml — oneshot readiness gate
 * that blocks until an authenticated PING answers. The unit has no
 * [Install] section, so enablement stays unmanaged: systemctl leaves it
 * static, and the swamp model's enabled: true was an acknowledged no-op.
 * state: running is the real gate.
 */
export const ready: SystemdUnitResource = {
  key: "valkey-ready.service",
  spec: {
    ssh: "athena",
    state: "running",
    preventDestroy: true,
    secretReferences: {
      adminPassword: "op://homelab/valkey.admin-password/password",
    },
    content: `[Unit]
Description=Valkey readiness check
Wants=valkey.service
After=valkey.service
Requires=valkey.service

[Service]
Type=oneshot
Environment=VALKEY_ADMIN_PASSWORD={{secret:adminPassword}}
ExecStart=/bin/sh -c 'podman exec valkey valkey-cli --no-auth-warning -a "$VALKEY_ADMIN_PASSWORD" ping | grep -qx PONG'
RemainAfterExit=yes
`,
  },
};
