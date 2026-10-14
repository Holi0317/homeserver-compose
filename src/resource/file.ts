import { createHash } from "node:crypto";
import * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import {
  checkedExec,
  shlexQuote,
  writeSftpFile,
  type TransportName,
} from "../lib/ssh.ts";
/**
 * File resource kind: converge a file's content on the host. Replaces the
 * swamp remote-ssh uploadFile activity. Object key = remote path.
 * Status convention: apply/check return digests; the secret value rule
 * analog is that content itself is never journaled twice (spec is journaled
 * at invocation time only).
 */

const PREVENT_DESTROY_DEFAULT = false;

export interface FileSpec {
  /** Exact desired content. */
  content: string;
  ssh?: TransportName;
  sudo?: boolean;
  mode?: string;
  /** Terraform-style guard honored by destroy; instance may raise it. */
  preventDestroy?: boolean;
}

export interface FileCheckResult {
  converged: boolean;
  observed: { digest: string | null };
}

export interface FileApplyResult {
  changed: boolean;
  digest: string;
}

export interface DestroyOptions {
  preventDestroy?: boolean;
  ssh?: TransportName;
  sudo?: boolean;
}

export interface FileResource {
  key: string;
  spec: FileSpec;
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function remoteDigest(
  path: string,
  sudo: boolean,
  ssh?: TransportName,
): Promise<string | null> {
  const result = await checkedExec(`sha256sum ${shlexQuote(path)}`, {
    ssh,
    sudo,
    okExitCodes: "any",
    timeoutSec: 60,
  });
  if (result.exitCode !== 0) return null;
  return result.stdout.trim().split(/\s+/)[0] ?? null;
}

export const file = restate.object({
  name: "File",
  handlers: {
    check: async (
      ctx: restate.ObjectContext,
      spec: FileSpec,
    ): Promise<FileCheckResult> => {
      const observed = await ctx.run(() =>
        remoteDigest(ctx.key, spec.sudo ?? false, spec.ssh),
      );
      const converged = observed === sha256(spec.content);
      return { converged, observed: { digest: observed } };
    },

    apply: async (
      ctx: restate.ObjectContext,
      { spec }: { spec: FileSpec },
    ): Promise<FileApplyResult> => {
      const sudo = spec.sudo ?? false;
      const mode = spec.mode ?? "0644";
      const path = ctx.key;
      const wanted = sha256(spec.content);
      const observed = await ctx.run(() => remoteDigest(path, sudo, spec.ssh));
      if (observed === wanted) {
        return { changed: false, digest: wanted };
      }

      await ctx.run(async () => {
        // SFTP stages content remotely before sudo mv + chmod. The post-mv
        // digest check catches incomplete or otherwise corrupted uploads.
        const staging = `/tmp/lab-upload-${crypto.randomUUID().slice(0, 8)}`;
        await writeSftpFile(staging, spec.content, { ssh: spec.ssh });
        const inner =
          `mv -f ${shlexQuote(staging)} ${shlexQuote(path)} && ` +
          `chmod ${mode} ${shlexQuote(path)}`;
        await checkedExec(inner, {
          ssh: spec.ssh,
          sudo,
          timeoutSec: 120,
        });
        const digest = await remoteDigest(path, sudo, spec.ssh);
        if (digest !== wanted) {
          throw new Error(
            `File ${path} digest after upload ${digest} does not match ${wanted}`,
          );
        }
      });
      return { changed: true, digest: wanted };
    },

    destroy: async (
      ctx: restate.ObjectContext,
      opts: DestroyOptions = {},
    ): Promise<{ destroyed: boolean }> => {
      const prevent = opts.preventDestroy ?? PREVENT_DESTROY_DEFAULT;
      if (prevent) {
        throw new TerminalError(`destroy prevented for ${ctx.key}`);
      }
      await ctx.run(() =>
        checkedExec(`rm -f ${shlexQuote(ctx.key)}`, {
          sudo: opts.sudo ?? false,
          ssh: opts.ssh,
        }),
      );
      return { destroyed: true };
    },
  },
});
