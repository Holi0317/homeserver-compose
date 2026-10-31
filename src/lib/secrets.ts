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
