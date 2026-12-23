import type { AptRepositoryResource } from "../../resource/apt/repository.ts";

/**
 * Instance port of models/bootstrap/apt-tailscale-repo.yaml. The swamp
 * workflow resolved the suite and key URL from a separate os-codename
 * exec data model; this port resolves `{{codename}}` inside the repository
 * resource itself. The comment renders byte-identical to the swamp-era
 * list file on the host (`# Tailscale packages for debian trixie`).
 */
export const tailscaleRepo: AptRepositoryResource = {
  key: "tailscale",
  spec: {
    ssh: "athena",
    name: "tailscale",
    uris: ["https://pkgs.tailscale.com/stable/debian"],
    suites: ["{{codename}}"],
    components: ["main"],
    signedBy: "/usr/share/keyrings/tailscale-archive-keyring.gpg",
    gpgKeyUrl:
      "https://pkgs.tailscale.com/stable/debian/{{codename}}.noarmor.gpg",
    comment: "Tailscale packages for debian {{codename}}",
  },
};
