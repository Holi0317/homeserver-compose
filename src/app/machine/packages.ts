import type { AptPackagesResource } from "../../resource/apt/packages.ts";

/**
 * Instance port of models/bootstrap/apt-base.yaml — the base package set of
 * the machine, shared by the bootstrap and storage domains (both swamp
 * workflows applied the same model).
 */
export const packages: AptPackagesResource = {
  key: "athena",
  spec: {
    ssh: "athena",
    packages: [
      "podman",
      "aardvark-dns",
      "neovim",
      "ncdu",
      "tailscale",
      "cifs-utils",
    ],
  },
};
