import { TerminalError, type ObjectContext } from "@restatedev/restate-sdk";
import { modelErrorMessage, type ModelContext } from "../../runtime/model.ts";
import { sshProfileRegistry } from "./profiles.ts";
import { sshTarget, type SshTarget } from "./service.ts";

export interface SshPin {
  ssh: string;
  fingerprint: string;
}

/** Look up the named or default profile inside the caller's journal step. */
export function configuredSshProfile(ssh = sshProfileRegistry.defaultName()) {
  return { ssh, profile: sshProfileRegistry.resolve(ssh) };
}

/** Journal the host identity under the resource's existing step name. */
export async function resolveSshPin(
  ctx: ModelContext,
  step: string,
  ssh?: string,
): Promise<SshPin> {
  return await ctx.run(step, () => {
    try {
      const target = configuredSshProfile(ssh);
      return {
        ssh: target.ssh,
        fingerprint: target.profile.hostKeyFingerprint,
      };
    } catch (error) {
      throw new TerminalError(modelErrorMessage(error));
    }
  });
}

/** Run commands only if the profile still resolves to the pinned host. */
export function pinnedSshExec(
  ctx: ObjectContext,
  target: SshPin,
): SshTarget["exec"] {
  const { exec } = sshTarget(ctx, target.ssh);
  return (args) =>
    exec({ ...args, expectedHostKeyFingerprint: target.fingerprint });
}
