import type { FileResource } from "../../resource/file.ts";

/**
 * Instance port of models/node/storagebox-credentials.yaml — the CIFS
 * credentials file consumed by srv-media.mount. Both values resolve from
 * 1Password inside the SSH write activity; the spec carries references
 * only. Mode and ownership match the live swamp render (root:root 0600).
 */
export const storageboxCredentials: FileResource = {
  key: "/etc/cifs/storagebox.creds",
  spec: {
    ssh: "athena",
    owner: "0",
    group: "0",
    mode: "0600",
    content: `username={{secret:user}}
password={{secret:password}}
`,
    secretReferences: {
      user: "op://homelab/hetzner.storagebox.user/password",
      password: "op://homelab/hetzner.storagebox.password/password",
    },
  },
};
