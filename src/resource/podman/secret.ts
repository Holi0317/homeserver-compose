import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../lib/model.ts";
import { verifyOpReference } from "../../lib/secrets.ts";
import { shlexQuote } from "../../lib/ssh.ts";
import { sshTarget } from "../ssh.ts";

/**
 * Podman secret resource kind. Port of the swamp-era
 * @holi0317/podman/secret convergence. Object key = secret name on the
 * remote host.
 *
 * Secret rule (design decision 2026-10-12): the op CLI lookup lives inside
 * the step that consumes the value, and the value must never appear in a
 * ctx.run output — only the secret id is journaled.
 */

const PREVENT_DESTROY_DEFAULT = false; // value is recoverable from 1Password

export const PodmanSecretSpecSchema = z.strictObject({
  /** 1Password reference resolved locally on the laptop via `op read`. */
  opReference: z.string().min(1),
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  sudo: z.boolean().optional(),
  preventDestroy: z.boolean().optional(),
});

export type PodmanSecretSpec = z.input<typeof PodmanSecretSpecSchema>;

export interface PodmanSecretRefreshResult {
  converged: boolean;
  observed: { exists: boolean; note: string };
}

export interface PodmanSecretApplyResult {
  secretId: string;
}

export interface PodmanSecretResource {
  key: string;
  spec: PodmanSecretSpec;
}

export const podmanSecret = defineModel({
  name: "PodmanSecret",
  spec: PodmanSecretSpecSchema,
  // Only the 1Password reference is stored; its resolved value never is.
  snapshotSpec: (spec) => ({ ...spec }),
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.opReference]),

  refresh: {
    handler: async ({ ctx, key, spec }): Promise<PodmanSecretRefreshResult> => {
      await verifyOpReference(ctx, spec.opReference);
      const target = sshTarget(ctx, spec.ssh);
      const inspected = await target.exec({
        command: `podman secret inspect ${shlexQuote(key)}`,
        sudo: spec.sudo ?? false,
        okExitCodes: "any",
      });
      const exists = inspected.exitCode === 0;
      return {
        converged: exists,
        observed: {
          exists,
          note: "content on the host is not compared; apply always replaces",
        },
      };
    },
  },

  apply: {
    handler: async ({ ctx, key, spec }): Promise<PodmanSecretApplyResult> => {
      const sudo = spec.sudo ?? false;
      await verifyOpReference(ctx, spec.opReference);
      const target = sshTarget(ctx, spec.ssh);

      // Keep op's value in the pipe; only Podman's non-secret ID is returned.
      const secretId = await target.pipeExec({
        localPrefix: `op read ${JSON.stringify(spec.opReference)} | tr -d '\\r\\n'`,
        command: `podman secret create --replace ${shlexQuote(key)} -`,
        sudo,
        timeoutSec: 120,
      });
      if (secretId.exitCode !== 0 || secretId.stdout.trim() === "") {
        throw new Error(
          `podman secret create --replace failed: ${secretId.stderr.trim()}`,
        );
      }
      return { secretId: secretId.stdout.trim() };
    },
  },

  destroy: {
    handler: async ({ ctx, key, spec }): Promise<{ destroyed: boolean }> => {
      const prevent = spec.preventDestroy ?? PREVENT_DESTROY_DEFAULT;
      if (prevent) {
        throw new TerminalError(`destroy prevented for ${key}`);
      }
      const target = sshTarget(ctx, spec.ssh);
      await target.exec({
        command: `podman secret rm ${shlexQuote(key)}`,
        sudo: spec.sudo ?? false,
        okExitCodes: "any",
      });
      return { destroyed: true };
    },
  },
});
