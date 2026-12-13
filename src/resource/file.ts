import { createHash } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../lib/model.ts";
import { shlexQuote } from "../lib/ssh.ts";
import { sshTarget, type SshTarget } from "./ssh.ts";
/**
 * File resource kind: converge a file's content on the host. Replaces the
 * swamp remote-ssh uploadFile activity. Object key = remote path.
 * Status convention: apply/refresh return digests; the secret value rule
 * analog is that content itself is never journaled twice (spec is journaled
 * at invocation time only).
 */

const PREVENT_DESTROY_DEFAULT = false;

export const FileSpecSchema = z.strictObject({
  /** Exact desired content. */
  content: z.string(),
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  sudo: z.boolean().optional(),
  mode: z.string().optional(),
  /** Terraform-style guard honored by destroy; instance may raise it. */
  preventDestroy: z.boolean().optional(),
});

export type FileSpec = z.input<typeof FileSpecSchema>;

export interface FileRefreshResult {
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
  target: SshTarget,
  path: string,
  sudo: boolean,
): Promise<string | null> {
  const result = await target.exec({
    command: `sha256sum ${shlexQuote(path)}`,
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
  snapshotSpec: ({ content, ...spec }) => ({
    ...spec,
    contentDigest: sha256(content),
  }),
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.content]),

  refresh: {
    handler: async ({ ctx, key, spec }): Promise<FileRefreshResult> => {
      const target = sshTarget(ctx, spec.ssh);
      const observed = await remoteDigest(target, key, spec.sudo ?? false);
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
      const target = sshTarget(ctx, spec.ssh);
      const observed = await remoteDigest(target, path, sudo);
      if (observed === wanted) {
        return { changed: false, digest: wanted };
      }

      // The SSH model stages the content and moves it into place. The
      // post-move digest check catches incomplete or corrupted uploads.
      await target.writeFile({
        path,
        content: spec.content,
        mode,
        sudo,
      });
      const digest = await remoteDigest(target, path, sudo);
      if (digest !== wanted) {
        throw new Error(
          `File ${path} digest after upload ${digest} does not match ${wanted}`,
        );
      }
      return { changed: true, digest: wanted };
    },
  },

  destroy: {
    handler: async ({ ctx, key, spec }): Promise<{ destroyed: boolean }> => {
      const prevent = spec.preventDestroy ?? PREVENT_DESTROY_DEFAULT;
      if (prevent) {
        throw new TerminalError(`destroy prevented for ${key}`);
      }
      const target = sshTarget(ctx, spec.ssh);
      await target.exec({
        command: `rm -f ${shlexQuote(key)}`,
        sudo: spec.sudo ?? false,
      });
      return { destroyed: true };
    },
  },
});
