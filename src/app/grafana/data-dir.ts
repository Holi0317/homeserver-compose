import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/** Port of models/apps/grafana/data-dir.yaml. */
export const dataDir: SystemdUnitResource = {
  key: "grafana-data-dir.service",
  spec: {
    ssh: "athena",
    sudo: true,
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare Grafana data and config directories (NVMe)
Before=grafana.service

[Service]
Type=oneshot
# Grafana state lives on the local NVMe root filesystem per the master
# plan; it is acceptable to lose on a rebuild.
ExecStart=/usr/bin/install -d -o root -g root -m 0755 /etc/grafana /etc/grafana/provisioning /etc/grafana/provisioning/datasources /etc/grafana/provisioning/dashboards /etc/grafana/provisioning/alerting /etc/grafana/provisioning/plugins /etc/grafana/dashboards
# /var/lib/grafana is bind-mounted into the container which runs as
# User=65534:65534 (nobody); root-owned dirs would be unwritable.
ExecStart=/usr/bin/install -d -o 65534 -g 65534 -m 0755 /var/lib/grafana
# The Quadlet bind-mounts grafana.ini as a single file; podman would
# auto-create a directory if it were missing on a fresh boot, so ensure a
# plain (empty) file exists. Convergence fills it via grafana-config.
ExecStart=/usr/bin/touch /etc/grafana/grafana.ini
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
