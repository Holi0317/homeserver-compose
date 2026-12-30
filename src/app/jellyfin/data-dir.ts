import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance port of models/apps/jellyfin/data-dir.yaml — oneshot
 * preparation of the persistent config/cache dirs, the ephemeral NVMe
 * transcode workspace, and this app's owned read-only media namespace
 * on the shared Storage Box mount.
 */
export const dataDir: SystemdUnitResource = {
  key: "jellyfin-data-dir.service",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Prepare Jellyfin persistent directories and media namespace
RequiresMountsFor=/srv/persistent /srv/media
Before=jellyfin.service

[Service]
Type=oneshot
# Config and cache live on the persistent block volume; the software
# transcode workspace is ephemeral NVMe by design (heavy-write, safe to
# lose). Media stays on the read-only /srv/media CIFS mount; the
# jellyfin/ subdirectory is this app's owned namespace on the shared box
# (Nextcloud and Immich get their own siblings).
ExecStart=/usr/bin/install -d -m 0755 /srv/persistent/jellyfin/config /srv/persistent/jellyfin/cache /var/tmp/jellyfin-transcodes
ExecStart=/usr/bin/install -d -m 0777 /srv/media/jellyfin/movies /srv/media/jellyfin/series /srv/media/jellyfin/music
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
`,
  },
};
