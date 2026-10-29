import { createHash } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel } from "../lib/model.ts";
import {
  checkedExec,
  shlexQuote,
  TransportNameSchema,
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

export const FileSpecSchema = z.strictObject({
  /** Exact desired content. */
  content: z.string(),
  ssh: TransportNameSchema.optional(),
  sudo: z.boolean().optional(),
  mode: z.string().optional(),
  /** Terraform-style guard honored by destroy; instance may raise it. */
  preventDestroy: z.boolean().optional(),
});

export type FileSpec = z.input<typeof FileSpecSchema>;

export interface FileCheckResult {
  converged: boolean;
  observed: { digest: string | null };
}

export interface FileApplyResult {
  changed: boolean;
  digest: string;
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

export const file = defineModel({
  name: "File",
  spec: FileSpecSchema,

  check: {
    handler: async ({ ctx, key, spec }): Promise<FileCheckResult> => {
      const observed = await ctx.run(() =>
        remoteDigest(key, spec.sudo ?? false, spec.ssh),
      );
      const converged = observed === sha256(spec.content);
      return { converged, observed: { digest: observed } };
    },
  },

  apply: {
    handler: async ({ ctx, key, spec }): Promise<FileApplyResult> => {
      const sudo = spec.sudo ?? false;
      const mode = spec.mode ?? "0644";
      const path = key;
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
  },

  destroy: {
    handler: async ({ ctx, key, spec }): Promise<{ destroyed: boolean }> => {
      const prevent = spec.preventDestroy ?? PREVENT_DESTROY_DEFAULT;
      if (prevent) {
        throw new TerminalError(`destroy prevented for ${key}`);
      }
      await ctx.run(() =>
        checkedExec(`rm -f ${shlexQuote(key)}`, {
          sudo: spec.sudo ?? false,
          ssh: spec.ssh,
        }),
      );
      return { destroyed: true };
    },
  },
});
