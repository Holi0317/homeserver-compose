import {
  checkedExecLocal,
  pipeIntoSsh,
  type RemoteRunResult,
  type ShellSpec,
  type TransportName,
} from "./ssh.ts";
import type { ModelContext } from "./model.ts";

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

/**
 * Stream a 1Password value directly into its remote consumer inside one durable
 * step. Only the remote command result is journaled; callers must keep that
 * result free of secret values as well.
 */
export async function pipeOpSecretIntoSsh(
  ctx: ModelContext,
  reference: string,
  remoteCommand: string,
  options: {
    ssh?: TransportName;
    sudo?: boolean;
    timeoutSec?: number;
    shell?: ShellSpec;
  } = {},
): Promise<RemoteRunResult> {
  return await ctx.run(() =>
    pipeIntoSsh(
      `op read ${JSON.stringify(reference)} | tr -d '\\r\\n'`,
      remoteCommand,
      options,
    ),
  );
}
