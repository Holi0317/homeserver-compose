import type { SystemdUnitResource } from "../../resource/systemd/unit.ts";

/**
 * Instance ports of the two machine mount models. Applies carry no forced
 * restart (swamp allowRecreate: false parity): a converged apply never
 * unmounts or remounts the live filesystems.
 */

/** Port of models/node/persistent-mount.yaml. */
export const persistentMount: SystemdUnitResource = {
  key: "srv-persistent.mount",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Persistent storage mount

[Mount]
What=/dev/disk/by-uuid/91aa51e7-96aa-45d8-ae2e-5ced3b4edc9d
Where=/srv/persistent
Type=ext4
Options=defaults,noatime

[Install]
WantedBy=local-fs.target
`,
  },
};

/**
 * Port of models/node/storagebox-media-mount.yaml. The Storage Box account
 * name appears in both the What line and its comment; both resolve from
 * 1Password inside the consuming run via the {{secret:storageboxUser}}
 * placeholder, never in a journaled input or output.
 */
export const mediaMount: SystemdUnitResource = {
  key: "srv-media.mount",
  spec: {
    ssh: "athena",
    enabled: true,
    state: "running",
    preventDestroy: true,
    content: `[Unit]
Description=Hetzner Storage Box media mount (CIFS)
# WAN network route must exist before systemd attempts the mount
Wants=network-online.target
After=network-online.target

[Mount]
# The box hostname is the main-account username: //{{secret:storageboxUser}}.your-storagebox.de/backup
What=//{{secret:storageboxUser}}.your-storagebox.de/backup
Where=/srv/media
Type=cifs
# uid-agnostic 0777 presentation: the mount is shared by containers with
# distinct UIDs (Nextcloud www-data, Jellyfin, Immich); Hetzner SMB has no
# unix extensions, so real access is gated by the SMB session, not local
# mode bits.
Options=rw,seal,mfsymlinks,noserverino,cache=loose,actimeo=30,iocharset=utf8,credentials=/etc/cifs/storagebox.creds,file_mode=0777,dir_mode=0777

[Install]
WantedBy=local-fs.target
`,
    secretReferences: {
      storageboxUser: "op://homelab/hetzner.storagebox.user/password",
    },
  },
};
