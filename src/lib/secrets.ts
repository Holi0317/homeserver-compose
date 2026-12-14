import { checkedExecLocal } from "./ssh.ts";
import type { ModelContext } from "./model.ts";

/**
 * Local secret helpers.
 *
 * The 1Password CLI runs on the laptop, next to the worker. Reading a secret
 * value stays local: it is piped into the remote consumer by the SSH model
 * and never appears in an invocation input, a run output or an error.
 */

/** Verify a 1Password reference without exposing its value to the journal. */
export async function verifyOpReference(
  ctx: ModelContext,
  reference: string,
): Promise<void> {
  await ctx.run(async () => {
    await checkedExecLocal(`op read ${JSON.stringify(reference)} >/dev/null`, {
      timeoutSec: 60,
    });
  });
}

async function readOpSecret(reference: string): Promise<string> {
  const result = await checkedExecLocal(
    `op read ${JSON.stringify(reference)}`,
    {
      timeoutSec: 60,
    },
  );
  return result.stdout.replace(/\r?\n$/, "");
}

/**
 * Resolve a secret and consume it inside the same activity. The callback must
 * return only non-secret data; the plaintext itself never enters the journal.
 */
export async function withOpSecret<T>(
  ctx: ModelContext,
  reference: string,
  consume: (value: string) => Promise<T>,
): Promise<T> {
  return await ctx.run("consume-op-secret", async () =>
    consume(await readOpSecret(reference)),
  );
}

const SECRET_PLACEHOLDER = /\{\{secret:([A-Za-z0-9._-]+)\}\}/g;

/** Resolve `{{secret:name}}` placeholders locally without journaling values. */
export async function resolveSecretTemplate(
  content: string,
  references: Record<string, string>,
): Promise<string> {
  const names = [
    ...new Set(
      [...content.matchAll(SECRET_PLACEHOLDER)].map((match) => match[1]),
    ),
  ];
  const values = new Map<string, string>();
  for (const name of names) {
    const reference = references[name];
    if (reference === undefined) {
      throw new Error(`No 1Password reference declared for secret '${name}'`);
    }
    values.set(name, await readOpSecret(reference));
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
  references: Record<string, string>,
  consume: (value: string) => T | Promise<T>,
): Promise<T> {
  return await ctx.run("resolve-secret-content", async () =>
    consume(await resolveSecretTemplate(content, references)),
  );
}
