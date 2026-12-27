import { readFileSync } from "node:fs";
import { TerminalError, type ObjectContext } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../runtime/model.ts";
import type { DestroyResult } from "../../runtime/ownership.ts";
import { SecretRefSchema, verifySecretRef } from "../../secrets/store.ts";
import { sshProfileRegistry } from "../ssh/profiles.ts";
import { sshTarget, type SshExecArgs } from "../ssh/service.ts";

/**
 * Podman secret resource kind. Port of the swamp-era
 * @holi0317/podman/secret convergence. Object key = secret name on the
 * remote host.
 *
 * The lookup lives inside the SSH activity that consumes the value. Only
 * the Podman secret ID, never the resolved value, is returned.
 */

const SECRET_OPERATION = readFileSync(
  new URL("./destroy-secret.py", import.meta.url),
  "utf8",
);

const secretIdSchema = z.string().regex(/^[0-9a-f]{25}$/);
const storeSchema = z.string().regex(/^\d+:\/[^\r\n]*$/);
const targetSchema = z.tuple([z.string().min(1), storeSchema]);
const bindingSchema = z.strictObject({
  ssh: z.string().min(1),
  secretId: secretIdSchema,
});
const probeSchema = z.strictObject({
  store: storeSchema,
  secretId: secretIdSchema.nullable(),
});
const appliedSchema = z.strictObject({
  secretId: secretIdSchema,
  created: z.boolean(),
});
const blockedSchema = z.strictObject({
  outcome: z.literal("blocked"),
  reason: z.string(),
});
const removalSchema = z.union([
  blockedSchema,
  z.strictObject({ outcome: z.enum(["removed", "alreadyAbsent"]) }),
]);

function operation(
  key: string,
  fingerprint: string,
  action: "probe" | "apply" | "destroy",
  binding?: z.output<typeof probeSchema>,
): SshExecArgs {
  return {
    command: { script: SECRET_OPERATION },
    shell: {
      shell: "python",
      env: {
        PODMAN_SECRET_NAME: key,
        PODMAN_SECRET_ACTION: action,
        ...(binding && {
          PODMAN_SECRET_STORE: binding.store,
          PODMAN_SECRET_ID: binding.secretId ?? "",
        }),
      },
    },
    expectedHostKeyFingerprint: fingerprint,
    okExitCodes: [0, 1],
    timeoutSec: 120,
  };
}

async function probe(
  ctx: ObjectContext,
  key: string,
  ssh: string,
  fingerprint: string,
) {
  const result = await sshTarget(ctx, ssh).exec(
    operation(key, fingerprint, "probe"),
  );
  if (result.exitCode !== 0)
    throw new Error(`Podman secret probe failed: ${result.stderr.trim()}`);
  const response: unknown = JSON.parse(result.stdout);
  const blocked = blockedSchema.safeParse(response);
  if (blocked.success) throw new TerminalError(blocked.data.reason);
  return probeSchema.parse(response);
}

async function remove(
  ctx: ObjectContext,
  key: string,
  ssh: string,
  fingerprint: string,
  binding: z.output<typeof probeSchema>,
): Promise<DestroyResult> {
  const result = await sshTarget(ctx, ssh).exec(
    operation(key, fingerprint, "destroy", binding),
  );
  if (result.exitCode !== 0)
    throw new Error(`Podman secret removal failed: ${result.stderr.trim()}`);
  return removalSchema.parse(JSON.parse(result.stdout));
}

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
  observed: { exists: boolean; secretId: string | null; note: string };
}

export interface PodmanSecretApplyResult {
  secretId: string;
  created: boolean;
}

export interface PodmanSecretResource {
  key: string;
  spec: PodmanSecretSpec;
}

export const podmanSecret = defineModel({
  name: "PodmanSecret",
  spec: PodmanSecretSpecSchema,
  resolveSpec: async (ctx, spec) => {
    const target = await ctx.run("resolve-podman-secret-host", () => {
      try {
        const ssh = spec.ssh ?? sshProfileRegistry.defaultName();
        return {
          ssh,
          fingerprint: sshProfileRegistry.resolve(ssh).hostKeyFingerprint,
        };
      } catch (error) {
        throw new TerminalError(modelErrorMessage(error));
      }
    });
    return {
      ...spec,
      ...target,
      before: await probe(ctx, ctx.key, target.ssh, target.fingerprint),
    };
  },
  // Only the logical reference is stored; its resolved value never is.
  snapshotSpec: ({ secretRef, ssh, preventDestroy }) => ({
    secretRef,
    ssh,
    preventDestroy,
  }),
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.secretRef]),

  refresh: {
    handler: async ({ ctx, key, spec }): Promise<PodmanSecretRefreshResult> => {
      await verifySecretRef(ctx, spec.secretRef);
      const observed = await probe(ctx, key, spec.ssh, spec.fingerprint);
      if (observed.store !== spec.before.store)
        throw new TerminalError("Podman secret store changed during refresh");
      const exists = observed.secretId !== null;
      return {
        converged: exists,
        observed: {
          exists,
          secretId: observed.secretId,
          note: "content on the host is not compared",
        },
      };
    },
  },

  apply: {
    handler: async ({ ctx, key, spec }): Promise<PodmanSecretApplyResult> => {
      // Resolve and pipe inside the SSH activity. The remote script never
      // projects stdin or raw Podman output.
      const result = await sshTarget(ctx, spec.ssh).pipeExec({
        ...operation(key, spec.fingerprint, "apply", spec.before),
        localPrefix: { secretRef: spec.secretRef, stripNewlines: true },
      });
      if (result.exitCode !== 0)
        throw new Error("Podman secret creation could not be confirmed");
      const response: unknown = JSON.parse(result.stdout);
      const blocked = blockedSchema.safeParse(response);
      if (blocked.success) throw new TerminalError(blocked.data.reason);
      return appliedSchema.parse(response);
    },
  },

  ownership: {
    target: (spec) => JSON.stringify([spec.fingerprint, spec.before.store]),
    destroySpec: bindingSchema,
    protect: (spec) => spec.preventDestroy,
    check: ({ spec, destroySpec }) => {
      if (
        spec.before.secretId !== null &&
        spec.before.secretId !== destroySpec.secretId
      ) {
        throw new TerminalError("Podman secret incarnation changed");
      }
    },
    bind: ({ spec, applied, refreshed, previous }) =>
      applied.secretId === refreshed.observed.secretId &&
      (applied.created || previous.kind === "owned")
        ? {
            kind: "owned",
            destroySpec: { ssh: spec.ssh, secretId: applied.secretId },
          }
        : { kind: "unknown" },
    destroy: ({ ctx, key, target, spec }) => {
      const [fingerprint, store] = targetSchema.parse(JSON.parse(target));
      return remove(ctx, key, spec.ssh, fingerprint, {
        store,
        secretId: spec.secretId,
      });
    },
  },

  destroy: {
    handler: async ({ ctx, key, spec }): Promise<{ destroyed: boolean }> => {
      const result = await remove(
        ctx,
        key,
        spec.ssh,
        spec.fingerprint,
        spec.before,
      );
      if (result.outcome === "blocked") {
        throw new TerminalError(
          `cannot destroy Podman secret ${key}: ${result.reason}`,
        );
      }
      return { destroyed: true };
    },
  },
  validateDestroy: ({ key, spec }) => {
    if (spec.preventDestroy)
      throw new TerminalError(`destroy prevented for ${key}`);
  },
});
