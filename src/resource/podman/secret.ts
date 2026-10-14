import * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import {
  checkedExec,
  checkedExecLocal,
  pipeIntoSsh,
  shlexQuote,
  type TransportName,
} from "../../lib/ssh.ts";

/**
 * Podman secret resource kind. Port of the swamp-era
 * @holi0317/podman/secret convergence. Object key = secret name on the
 * remote host.
 *
 * Secret rule (design decision 2026-10-12): the op CLI lookup lives inside
 * the step that consumes the value, and the value must never appear in a
 * ctx.run output — only the secret id is journaled.
 */

const PREVENT_DESTROY_DEFAULT = false; // value is recoverable from 1Password

export interface PodmanSecretSpec {
  /** 1Password reference resolved locally on the laptop via `op read`. */
  opReference: string;
  ssh?: TransportName;
  sudo?: boolean;
  preventDestroy?: boolean;
}

export interface PodmanSecretCheckResult {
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

export const podmanSecret = restate.object({
  name: "PodmanSecret",
  handlers: {
    check: async (
      ctx: restate.ObjectContext,
      spec: PodmanSecretSpec,
    ): Promise<PodmanSecretCheckResult> => {
      await ctx.run(async () => {
        const resolved = await checkedExecLocal(
          `op read ${JSON.stringify(spec.opReference)} >/dev/null`,
          { timeoutSec: 60 },
        );
        return resolved.exitCode === 0;
      });
      const inspected = await ctx.run(() =>
        checkedExec(`podman secret inspect ${shlexQuote(ctx.key)}`, {
          ssh: spec.ssh,
          sudo: spec.sudo ?? false,
          okExitCodes: "any",
        }),
      );
      const exists = inspected.exitCode === 0;
      return {
        converged: exists,
        observed: {
          exists,
          note: "content on the host is not compared; apply always replaces",
        },
      };
    },

    apply: async (
      ctx: restate.ObjectContext,
      { spec }: { spec: PodmanSecretSpec },
    ): Promise<PodmanSecretApplyResult> => {
      const sudo = spec.sudo ?? false;
      const resolved = await ctx.run(async () => {
        const result = await checkedExecLocal(
          `op read ${JSON.stringify(spec.opReference)} >/dev/null`,
          { timeoutSec: 60 },
        );
        return result.exitCode === 0;
      });
      if (!resolved) {
        throw new Error(
          `1Password reference ${spec.opReference} did not resolve`,
        );
      }

      const secretId = await ctx.run(async () => {
        const { promise, resolve, reject } = Promise.withResolvers<{
          exitCode: number | null;
          stdout: string;
          stderr: string;
        }>();
        // tr strips CR/LF from the op output: the bare pipe created a secret
        // with a trailing newline and Caddy's dynamic-dns module rejected the
        // token during config validate (caught live on e2e-2).
        pipeIntoSsh(
          `op read ${JSON.stringify(spec.opReference)} | tr -d '\\r\\n'`,
          `podman secret create --replace ${shlexQuote(ctx.key)} -`,
          { ssh: spec.ssh, sudo, timeoutSec: 120 },
        ).then(resolve, reject);
        return promise;
      });
      if (secretId.exitCode !== 0 || secretId.stdout.trim() === "") {
        throw new Error(
          `podman secret create --replace failed: ${secretId.stderr.trim()}`,
        );
      }
      return { secretId: secretId.stdout.trim() };
    },

    destroy: async (
      ctx: restate.ObjectContext,
      opts: {
        preventDestroy?: boolean;
        ssh?: TransportName;
        sudo?: boolean;
      } = {},
    ): Promise<{ destroyed: boolean }> => {
      const prevent = opts.preventDestroy ?? PREVENT_DESTROY_DEFAULT;
      if (prevent) {
        throw new TerminalError(`destroy prevented for ${ctx.key}`);
      }
      await ctx.run(() =>
        checkedExec(`podman secret rm ${shlexQuote(ctx.key)}`, {
          ssh: opts.ssh,
          sudo: opts.sudo ?? false,
          okExitCodes: "any",
        }),
      );
      return { destroyed: true };
    },
  },
});
