import { execFile } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import { ATHENA_HOST, checkedExec, shlexQuote, SSH_BASE } from "../lib/ssh.ts";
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
): Promise<string | null> {
  const result = await checkedExec(`sha256sum ${shlexQuote(path)}`, {
    sudo,
    okExitCodes: "any",
    timeoutSec: 60,
  });
  if (result.exitCode !== 0) return null;
  return result.stdout.trim().split(/\s+/)[0] ?? null;
}

/** scp a locally stage file to athena:/staging (mkdir dwarfs atomicity). */
async function scpPush(
  localPath: string,
  remoteStaging: string,
  timeoutSec = 120,
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  execFile(
    "scp",
    [...SSH_BASE, localPath, `${ATHENA_HOST}:${remoteStaging}`],
    { timeout: timeoutSec * 1000 },
    (error) => {
      if (error === undefined || error === null) resolve();
      else reject(error);
    },
  );
  await promise;
}

export const file = restate.object({
  name: "File",
  handlers: {
    check: async (
      ctx: restate.ObjectContext,
      spec: FileSpec,
    ): Promise<FileCheckResult> => {
      const observed = await ctx.run(() =>
        remoteDigest(ctx.key, spec.sudo ?? false),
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
      const observed = await ctx.run(() => remoteDigest(path, sudo));
      if (observed === wanted) {
        return { changed: false, digest: wanted };
      }

      await ctx.run(async () => {
        // Local staging -> scp -> sudo mv + chmod. mv -f / rm -f make the
        // whole step retriable; the post-mv digest verify catches all else.
        const staging = `/tmp/lab-upload-${crypto.randomUUID().slice(0, 8)}`;
        const localPath = join(tmpdir(), staging.split("/").pop() ?? "upload");
        await rm(localPath, { force: true });
        await writeFile(localPath, spec.content);
        try {
          await scpPush(localPath, staging);
          const inner =
            `mv -f ${shlexQuote(staging)} ${shlexQuote(path)} && ` +
            `chmod ${mode} ${shlexQuote(path)}`;
          await checkedExec(
            sudo ? `sudo -n sh -c ${shlexQuote(inner)}` : inner,
            {
              sudo: false,
              timeoutSec: 120,
            },
          );
          const digest = await remoteDigest(path, sudo);
          if (digest !== wanted) {
            throw new Error(
              `File ${path} digest after upload ${digest} does not match ${wanted}`,
            );
          }
        } finally {
          await rm(localPath, { force: true });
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
        }),
      );
      return { destroyed: true };
    },
  },
});
