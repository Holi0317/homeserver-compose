import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/postgres/ready.yaml — oneshot readiness gate
 * between the container and the bootstrap role/database adoption. The unit
 * has no [Install] section, so enablement stays unmanaged: systemctl leaves
 * it static, and the swamp model's enabled: true was an acknowledged no-op.
 * state: running is the real gate — starting this oneshot blocks until
 * pg_isready succeeds inside the container.
 */
export const ready: SystemdUnitResource = {
  key: "postgres-ready.service",
  spec: {
    ssh: "athena",
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Postgres readiness check
Wants=postgres.service
After=postgres.service
Requires=postgres.service

[Service]
Type=oneshot
ExecStart=/usr/bin/podman exec postgres pg_isready -U postgres
RemainAfterExit=yes
`,
  },
};
