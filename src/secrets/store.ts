import * as z from "zod";
import type { ModelContext } from "../runtime/model.ts";
import { onePassword } from "./onepassword.ts";

/** A logical name, independent of the provider's vault, path or field. */
export const SecretRefSchema = z
  .string()
  .regex(/^[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*$/);
export type SecretRef = z.infer<typeof SecretRefSchema>;

/** Worker-local operations. Call only inside the consuming activity. */
export interface SecretStore {
  resolve(ref: SecretRef): Promise<string>;
  verify(ref: SecretRef): Promise<void>;
}

/** Separate capability for opted-in publishers. Call inside the activity. */
export interface SecretWriter {
  /** Fill a provisioned destination, retry the same value, or fail on conflict. */
  write(destination: SecretRef, value: string): Promise<void>;
}

export const secretStore: SecretStore = onePassword;

export async function verifySecretRef(
  ctx: ModelContext,
  ref: SecretRef,
): Promise<void> {
  await ctx.run(() => secretStore.verify(ref));
}

/**
 * Resolve a secret and consume it inside the same activity. The callback must
 * return only non-secret data; the plaintext itself never enters the journal.
 */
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
