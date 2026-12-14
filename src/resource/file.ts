import { createHash } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import {
  defineModel,
  modelErrorMessage,
  type ModelContext,
} from "../lib/model.ts";
import { withResolvedSecretContent } from "../lib/secrets.ts";
import { shlexQuote } from "../lib/ssh.ts";
import { sshTarget, type SshTarget } from "./ssh.ts";
/**
 * File resource kind: converge a file's content on the host. Replaces the
 * swamp remote-ssh uploadFile activity. Object key = remote path.
 * Status convention: apply/refresh return digests; secret-bearing content is
 * represented by references in the spec and resolved only inside SSH run steps.
 */

const PREVENT_DESTROY_DEFAULT = false;

export const FileSpecSchema = z.strictObject({
  /** Exact desired content, optionally containing {{secret:name}} placeholders. */
  content: z.string(),
  /** 1Password references keyed by secret placeholder name. */
  secretReferences: z.record(z.string().min(1), z.string().min(1)).optional(),
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  sudo: z.boolean().optional(),
  mode: z
    .string()
    .regex(/^[0-7]{3,4}$/)
    .optional(),
  /** Numeric remote user/group IDs. */
  owner: z
    .string()
    .regex(/^[0-9]+$/)
    .optional(),
  group: z
    .string()
    .regex(/^[0-9]+$/)
    .optional(),
  /** Terraform-style guard honored by destroy; instance may raise it. */
  preventDestroy: z.boolean().optional(),
});

export type FileSpec = z.input<typeof FileSpecSchema>;

export interface FileRefreshResult {
  converged: boolean;
  observed: {
    digest: string | null;
    metadata: {
      mode: string;
      owner: string;
      group: string;
    } | null;
  };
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

async function desiredDigest(
  ctx: ModelContext,
  spec: FileSpec,
): Promise<string> {
  if (spec.secretReferences === undefined) return sha256(spec.content);
  return await withResolvedSecretContent(
    ctx,
    spec.content,
    spec.secretReferences,
    sha256,
  );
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

async function remoteMetadata(
  target: SshTarget,
  path: string,
  spec: FileSpec,
): Promise<{
  matches: boolean;
  observed: FileRefreshResult["observed"]["metadata"];
}> {
  if (
    spec.mode === undefined &&
    spec.owner === undefined &&
    spec.group === undefined
  ) {
    return { matches: true, observed: null };
  }
  const result = await target.exec({
    command: `stat -c '%a %u %g' ${shlexQuote(path)}`,
    sudo: spec.sudo ?? false,
    okExitCodes: "any",
    timeoutSec: 60,
  });
  if (result.exitCode !== 0) return { matches: false, observed: null };
  const [mode = "", owner = "", group = ""] = result.stdout.trim().split(/\s+/);
  const matches =
    (spec.mode === undefined ||
      Number.parseInt(mode, 8) === Number.parseInt(spec.mode, 8)) &&
    (spec.owner === undefined || owner === spec.owner) &&
    (spec.group === undefined || group === spec.group);
  return { matches, observed: { mode, owner, group } };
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
      const wanted = await desiredDigest(ctx, spec);
      const digest = await remoteDigest(target, key, spec.sudo ?? false);
      const metadata = await remoteMetadata(target, key, spec);
      return {
        converged: digest === wanted && metadata.matches,
        observed: { digest, metadata: metadata.observed },
      };
    },
  },

  apply: {
    handler: async ({ ctx, key, spec }): Promise<FileApplyResult> => {
      const sudo = spec.sudo ?? false;
      const path = key;
      const wanted = await desiredDigest(ctx, spec);
      const target = sshTarget(ctx, spec.ssh);
      const observed = await remoteDigest(target, path, sudo);
      const metadata = await remoteMetadata(target, path, spec);
      if (observed === wanted && metadata.matches) {
        return { changed: false, digest: wanted };
      }

      // The SSH model resolves any secret placeholders inside its run step,
      // stages the content, and atomically moves it into place.
      await target.writeFile({
        path,
        content: spec.content,
        secretReferences: spec.secretReferences,
        mode: spec.mode ?? "0644",
        owner: spec.owner,
        group: spec.group,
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
