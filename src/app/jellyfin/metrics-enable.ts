import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Mapping port of models/apps/jellyfin/metrics-enable.yaml. The swamp
 * @adam/cfgmgmt/line model flipped <EnableMetrics> in Jellyfin's
 * system.xml over SSH from the laptop; the repo convention (cf. wave 2b:
 * @adam/cfgmgmt/directory -> oneshot install unit) keeps the edit on the
 * host as an idempotent oneshot unit. The sed is a no-op once the
 * element already reads true; on a fresh config volume it inserts the
 * element before </Configuration>. Before= alone (no Requires) means a
 * failing run on a not-yet-generated system.xml never blocks the
 * container start.
 */
export const metricsEnable: SystemdUnitResource = {
  key: "jellyfin-metrics-enable.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Enable Jellyfin Prometheus metrics in system.xml
RequiresMountsFor=/srv/persistent/jellyfin
Before=jellyfin.service

[Service]
Type=oneshot
ExecStart=/bin/sh -c 'f=/srv/persistent/jellyfin/config/config/system.xml; if grep -q "<EnableMetrics>" "$f"; then sed -i "s|<EnableMetrics>[^<]*</EnableMetrics>|<EnableMetrics>true</EnableMetrics>|g" "$f"; else sed -i "s|</Configuration>|<EnableMetrics>true</EnableMetrics>\\n</Configuration>|" "$f"; fi'
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
