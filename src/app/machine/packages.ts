import type { AptPackagesResource } from "../../resource/apt/packages.ts";

export const bootstrapPackages: AptPackagesResource = {
  key: "athena/bootstrap",
  spec: {
    ssh: "athena",
    packages: ["podman", "aardvark-dns", "neovim", "ncdu", "tailscale"],
  },
};

export const storagePackages: AptPackagesResource = {
  key: "athena/storage",
  spec: {
    ssh: "athena",
    packages: ["cifs-utils"],
  },
};
