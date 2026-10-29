import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel } from "../../lib/model.ts";
import { pipeOpSecretIntoSsh, verifyOpReference } from "../../lib/secrets.ts";
import { checkedExec, shlexQuote, TransportNameSchema } from "../../lib/ssh.ts";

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
  ssh: TransportNameSchema.optional(),
  sudo: z.boolean().optional(),
  preventDestroy: z.boolean().optional(),
});

export type PodmanSecretSpec = z.input<typeof PodmanSecretSpecSchema>;

export interface PodmanSecretCheckResult {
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

  check: {
    handler: async ({ ctx, key, spec }): Promise<PodmanSecretCheckResult> => {
      await verifyOpReference(ctx, spec.opReference);
      const inspected = await ctx.run(() =>
        checkedExec(`podman secret inspect ${shlexQuote(key)}`, {
          ssh: spec.ssh,
          sudo: spec.sudo ?? false,
          okExitCodes: "any",
        }),
      );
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

      // Keep op's value in the pipe; only Podman's non-secret ID is returned.
      const secretId = await pipeOpSecretIntoSsh(
        ctx,
        spec.opReference,
        `podman secret create --replace ${shlexQuote(key)} -`,
        { ssh: spec.ssh, sudo, timeoutSec: 120 },
      );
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
      await ctx.run(() =>
        checkedExec(`podman secret rm ${shlexQuote(key)}`, {
          ssh: spec.ssh,
          sudo: spec.sudo ?? false,
          okExitCodes: "any",
        }),
      );
      return { destroyed: true };
    },
  },
});
