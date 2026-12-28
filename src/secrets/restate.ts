import type { ModelContext } from "../runtime/model.ts";
import { secretStore, type SecretRef } from "./store.ts";

export async function verifySecretRef(
  ctx: ModelContext,
  ref: SecretRef,
): Promise<void> {
  await ctx.run(() => secretStore.verify(ref));
}

/** Resolve and consume inside the same activity; return only non-secret data. */
export async function withSecret<T>(
  ctx: ModelContext,
  ref: SecretRef,
  consume: (value: string) => Promise<T>,
): Promise<T> {
  // Keep the existing activity name for Restate replay.
  return await ctx.run("consume-op-secret", async () =>
    consume(await secretStore.resolve(ref)),
  );
}
