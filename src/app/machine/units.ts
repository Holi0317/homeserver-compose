import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance ports of the machine systemd models: the podman prune pair and
 * the journald service convergence handle. The journald port drops the
 * swamp `enabled: true` — systemd-journald is a static unit (no [Install],
 * verified live), the wave-3a/3b precedent — and the workflow restarts it
 * explicitly, matching the swamp `restart` method.
 */

/** Port of models/bootstrap/podman-prune-service.yaml. */
export const podmanPruneService: SystemdUnitResource = {
  key: "podman-image-prune.service",
  spec: {
    ssh: "athena",
    enabled: false,
    state: "stopped",
    preventDestroy: true,
    content: `[Unit]
Description=Prune dangling Podman images

[Service]
Type=oneshot
ExecStart=/usr/bin/podman image prune -f
`,
  },
};

/** Port of models/bootstrap/podman-prune-timer.yaml. */
export const podmanPruneTimer: SystemdUnitResource = {
  key: "podman-image-prune.timer",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Weekly prune of dangling Podman images

[Timer]
OnCalendar=Sun *-*-* 04:00:00
Persistent=true

[Install]
WantedBy=timers.target
`,
  },
};

/**
 * Convergence handle for systemd-journald (port of
 * models/bootstrap/journald-restart.yaml). The unit file belongs to the
 * OS package: no content, enablement left to systemd's static state.
 */
export const journaldUnit: SystemdUnitResource = {
  key: "systemd-journald.service",
  spec: {
    ssh: "athena",
    state: "running",
  },
};
