import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../runtime/model.ts";
import { sshProfileRegistry } from "../ssh/profiles.ts";
import { sshTarget, type SshTarget } from "../ssh/service.ts";

/**
 * Apt packages resource kind: converge a set of deb packages as installed on
 * one host. Port of the swamp-era @adam/cfgmgmt/apt model, scoped to the
 * `ensure: present` semantics the repository uses. Object key = the package
 * set identity (convention: host name and domain).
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

// Package names travel in the environment, not in shell source.
const probeMissing = `for p in $PACKAGES; do
  if ! dpkg-query -W -f='\${Status}' "$p" 2>/dev/null | grep -q 'ok installed'; then
    echo "$p"
  fi
done`;

// Different resource keys on the same host share this lock. Recheck after
// acquiring it so the result only includes packages this invocation installed.
const installMissing = `exec 9>/run/homeserver-compose-apt.lock
flock -x 9
missing=$(
${probeMissing}
)
if [[ -n $missing ]]; then
  mapfile -t packages <<< "$missing"
  apt-get install -y -- "\${packages[@]}" >&2
  printf '%s\\n' "$missing"
fi`;

function packageNames(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

async function missingPackages(
  target: SshTarget,
  packages: string[],
  expectedHostKeyFingerprint: string,
): Promise<string[]> {
  const result = await target.exec({
    command: { script: probeMissing },
    shell: { env: { PACKAGES: packages.join(" ") } },
    expectedHostKeyFingerprint,
    timeoutSec: 60,
  });
  return packageNames(result.stdout);
}

export const aptPackages = defineModel({
  name: "AptPackages",
  spec: AptPackagesSpecSchema,
  resolveSpec: async (ctx, spec) => {
    const { ssh, hostKeyFingerprint } = await ctx.run(
      "resolve-apt-target",
      () => {
        try {
          const ssh = spec.ssh ?? sshProfileRegistry.defaultName();
          return {
            ssh,
            hostKeyFingerprint:
              sshProfileRegistry.resolve(ssh).hostKeyFingerprint,
          };
        } catch (error) {
          throw new TerminalError(modelErrorMessage(error));
        }
      },
    );
    return { ...spec, ssh, hostKeyFingerprint };
  },
  ownership: {
    target: (spec) => `ssh:${spec.hostKeyFingerprint}`,
    destroySpec: z.never(),
    bind: () => ({ kind: "external" }),
  },
  snapshotSpec: ({ ssh, packages }) => ({ ssh, packages }),
  snapshotError: (error) => modelErrorMessage(error),

  refresh: {
    handler: async ({ ctx, spec }): Promise<AptPackagesRefreshResult> => {
      const target = sshTarget(ctx, spec.ssh);
      const missing = await missingPackages(
        target,
        spec.packages,
        spec.hostKeyFingerprint,
      );
      return { converged: missing.length === 0, observed: { missing } };
    },
  },

  apply: {
    handler: async ({ ctx, spec }): Promise<AptPackagesApplyResult> => {
      const target = sshTarget(ctx, spec.ssh);
      const missing = await missingPackages(
        target,
        spec.packages,
        spec.hostKeyFingerprint,
      );
      if (missing.length === 0) return { changed: false, installed: [] };
      const result = await target.exec({
        command: { script: installMissing },
        shell: {
          env: {
            PACKAGES: missing.join(" "),
            DEBIAN_FRONTEND: "noninteractive",
          },
        },
        expectedHostKeyFingerprint: spec.hostKeyFingerprint,
        timeoutSec: 600,
      });
      const installed = packageNames(result.stdout);
      return { changed: installed.length > 0, installed };
    },
  },
});
