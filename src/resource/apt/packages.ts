import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../lib/model.ts";
import { sshTarget, type SshTarget } from "../ssh.ts";

/**
 * Apt packages resource kind: converge a set of deb packages as installed on
 * one host. Port of the swamp-era @adam/cfgmgmt/apt model, scoped to the
 * `ensure: present` semantics the repository uses. Object key = the package
 * set identity (convention: the host name it belongs to).
 *
 * The missing-package probe is the same check `apply` acts on, so a
 * converged apply installs nothing and runs no apt command at all.
 */

const PackageNameSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^[a-z0-9][a-z0-9.+_-]*$/i,
    "Package names contain only letters, digits, dots, plus, hyphens, and underscores",
  );

export const AptPackagesSpecSchema = z.strictObject({
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  /** Deb packages that must be installed. */
  packages: z.array(PackageNameSchema).min(1).max(100),
});

export type AptPackagesSpec = z.input<typeof AptPackagesSpecSchema>;

export interface AptPackagesRefreshResult {
  converged: boolean;
  observed: {
    /** Packages of the spec that are not installed on the host. */
    missing: string[];
  };
}

export interface AptPackagesApplyResult {
  changed: boolean;
  /** Packages this apply installed (empty when already converged). */
  installed: string[];
}

export interface AptPackagesResource {
  key: string;
  spec: AptPackagesSpec;
}

/**
 * List the packages of the set that are not installed. The package list
 * travels as an environment value, never as shell source; the journaled
 * result is the missing list, never apt output.
 */
async function missingPackages(
  target: SshTarget,
  packages: string[],
): Promise<string[]> {
  const result = await target.exec({
    command: {
      script: `for p in $PACKAGES; do
  if ! dpkg-query -W -f='\${Status}' "$p" 2>/dev/null | grep -q 'ok installed'; then
    echo "$p"
  fi
done`,
    },
    shell: { env: { PACKAGES: packages.join(" ") } },
    timeoutSec: 60,
  });
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export const aptPackages = defineModel({
  name: "AptPackages",
  spec: AptPackagesSpecSchema,
  snapshotSpec: (spec) => ({ ...spec }),
  snapshotError: (error) => modelErrorMessage(error),

  refresh: {
    handler: async ({ ctx, spec }): Promise<AptPackagesRefreshResult> => {
      const target = sshTarget(ctx, spec.ssh);
      const missing = await missingPackages(target, spec.packages);
      return { converged: missing.length === 0, observed: { missing } };
    },
  },

  apply: {
    handler: async ({ ctx, spec }): Promise<AptPackagesApplyResult> => {
      const target = sshTarget(ctx, spec.ssh);
      const missing = await missingPackages(target, spec.packages);
      if (missing.length === 0) return { changed: false, installed: [] };
      await target.exec({
        command: {
          script: `apt-get install -y -- $PACKAGES`,
        },
        shell: {
          env: {
            PACKAGES: missing.join(" "),
            DEBIAN_FRONTEND: "noninteractive",
          },
        },
        timeoutSec: 600,
      });
      return { changed: true, installed: missing };
    },
  },
});
