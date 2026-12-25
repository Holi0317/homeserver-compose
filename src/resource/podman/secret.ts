import { readFileSync } from "node:fs";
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

const DESTROY_SCRIPT = readFileSync(
  new URL("./destroy-secret.py", import.meta.url),
  "utf8",
);

export const PodmanSecretSpecSchema = z.strictObject({
  secretRef: SecretRefSchema,
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  // The value is recoverable from the secret store.
  preventDestroy: z.boolean().default(false),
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
      if (spec.preventDestroy) {
        throw new TerminalError(`destroy prevented for ${key}`);
      }
      const result = await sshTarget(ctx, spec.ssh).exec({
        command: { script: DESTROY_SCRIPT },
        shell: { shell: "python", env: { PODMAN_SECRET_NAME: key } },
        okExitCodes: [0, 1],
      });
      if (result.exitCode !== 0) {
        throw new TerminalError(
          `cannot destroy Podman secret ${key}: ${result.stderr.trim()}`,
        );
      }
      return { destroyed: true };
    },
  },
});
