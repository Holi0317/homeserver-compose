import * as z from "zod";
import type { ModelContext } from "./model.ts";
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

const SECRET_PLACEHOLDER = /\{\{secret:([A-Za-z0-9._-]+)\}\}/g;

/** Resolve `{{secret:name}}` placeholders locally without journaling values. */
export async function resolveSecretTemplate(
  content: string,
  references: Readonly<Record<string, SecretRef>>,
  resolve = (ref: SecretRef) => secretStore.resolve(ref),
): Promise<string> {
  const names = [
    ...new Set(
      [...content.matchAll(SECRET_PLACEHOLDER)].map((match) => match[1]),
    ),
  ];
  if (names.length === 0) return content;
  const values = new Map<string, string>();
  for (const name of names) {
    if (!Object.hasOwn(references, name)) {
      throw new Error(`No reference declared for secret '${name}'`);
    }
    values.set(name, await resolve(references[name]));
  }
  return content.replaceAll(SECRET_PLACEHOLDER, (_match, name: string) => {
    const value = values.get(name);
    if (value === undefined) {
      throw new Error(`Secret '${name}' was not resolved`);
    }
    return value;
  });
}

/** Resolve a secret-bearing template and consume it inside one run step. */
export async function withResolvedSecretContent<T>(
  ctx: ModelContext,
  content: string,
  references: Readonly<Record<string, SecretRef>>,
  consume: (value: string) => T | Promise<T>,
): Promise<T> {
  return await ctx.run("resolve-secret-content", async () =>
    consume(await resolveSecretTemplate(content, references)),
  );
}
