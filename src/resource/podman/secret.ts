import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../runtime/model.ts";
import { SecretRefSchema, verifySecretRef } from "../../secrets/store.ts";
import { sshTarget } from "../ssh/service.ts";

/**
 * Podman secret resource kind. Port of the swamp-era
 * @holi0317/podman/secret convergence. Object key = secret name on the
 * remote host.
 *
 * The lookup lives inside the SSH activity that consumes the value. Only
 * the Podman secret ID, never the resolved value, is returned.
 */

const PREVENT_DESTROY_DEFAULT = false; // value is recoverable from the store

export const PodmanSecretSpecSchema = z.strictObject({
  secretRef: SecretRefSchema,
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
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
  // Only the logical reference is stored; its resolved value never is.
  snapshotSpec: (spec) => ({ ...spec }),
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.secretRef]),

  refresh: {
    handler: async ({ ctx, key, spec }): Promise<PodmanSecretRefreshResult> => {
      await verifySecretRef(ctx, spec.secretRef);
      const target = sshTarget(ctx, spec.ssh);
      const inspected = await target.exec({
        command: ["podman", "secret", "inspect", "--", key],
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
      const target = sshTarget(ctx, spec.ssh);

      // Resolve and pipe inside the SSH activity.
      const secretId = await target.pipeExec({
        localPrefix: {
          secretRef: spec.secretRef,
          stripNewlines: true,
        },
        command: ["podman", "secret", "create", "--replace", key, "-"],
        timeoutSec: 120,
      });
      if (secretId.exitCode !== 0 || secretId.stdout.trim() === "") {
        throw new Error("podman secret create --replace returned no secret ID");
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
        command: ["podman", "secret", "rm", "--", key],
        okExitCodes: "any",
      });
      return { destroyed: true };
    },
  },
});
