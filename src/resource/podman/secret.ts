import * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { modelSpecInput, parseModelInput } from "../../lib/model.ts";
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
const PodmanSecretInputSchema = modelSpecInput(PodmanSecretSpecSchema);
const PodmanSecretDestroyInputSchema = z.strictObject({
  preventDestroy: z.boolean().optional(),
  ssh: TransportNameSchema.optional(),
  sudo: z.boolean().optional(),
});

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

export const podmanSecret = restate.object({
  name: "PodmanSecret",
  handlers: {
    check: async (
      ctx: restate.ObjectContext,
      input: z.input<typeof PodmanSecretInputSchema>,
    ): Promise<PodmanSecretCheckResult> => {
      const { spec } = parseModelInput(PodmanSecretInputSchema, input);
      await verifyOpReference(ctx, spec.opReference);
      const inspected = await ctx.run(() =>
        checkedExec(`podman secret inspect ${shlexQuote(ctx.key)}`, {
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

    apply: async (
      ctx: restate.ObjectContext,
      input: z.input<typeof PodmanSecretInputSchema>,
    ): Promise<PodmanSecretApplyResult> => {
      const { spec } = parseModelInput(PodmanSecretInputSchema, input);
      const sudo = spec.sudo ?? false;
      await verifyOpReference(ctx, spec.opReference);

      // Keep op's value in the pipe; only Podman's non-secret ID is returned.
      const secretId = await pipeOpSecretIntoSsh(
        ctx,
        spec.opReference,
        `podman secret create --replace ${shlexQuote(ctx.key)} -`,
        { ssh: spec.ssh, sudo, timeoutSec: 120 },
      );
      if (secretId.exitCode !== 0 || secretId.stdout.trim() === "") {
        throw new Error(
          `podman secret create --replace failed: ${secretId.stderr.trim()}`,
        );
      }
      return { secretId: secretId.stdout.trim() };
    },

    destroy: async (
      ctx: restate.ObjectContext,
      input: z.input<typeof PodmanSecretDestroyInputSchema> = {},
    ): Promise<{ destroyed: boolean }> => {
      const opts = parseModelInput(PodmanSecretDestroyInputSchema, input);
      const prevent = opts.preventDestroy ?? PREVENT_DESTROY_DEFAULT;
      if (prevent) {
        throw new TerminalError(`destroy prevented for ${ctx.key}`);
      }
      await ctx.run(() =>
        checkedExec(`podman secret rm ${shlexQuote(ctx.key)}`, {
          ssh: opts.ssh,
          sudo: opts.sudo ?? false,
          okExitCodes: "any",
        }),
      );
      return { destroyed: true };
    },
  },
});
