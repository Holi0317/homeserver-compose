import { createHash } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import {
  defineModel,
  modelErrorMessage,
  type ModelContext,
} from "../../runtime/model.ts";
import { SecretRefSchema, secretStore } from "../../secrets/store.ts";
import { resolveSecretTemplate } from "../../template/render.ts";
import { sshTarget, type SshTarget } from "../ssh/service.ts";
import { readRepoFile, RepoFilePathSchema } from "./repo-file.ts";
/**
 * File resource kind: converge a file's content on the host. Replaces the
 * swamp remote-ssh uploadFile activity. Object key = remote path.
 * Status convention: apply/refresh return digests; secret-bearing content is
 * represented by references in the spec and resolved only inside SSH run steps.
 */

const PREVENT_DESTROY_DEFAULT = false;

const fileMetadataSchema = z.strictObject({
  /** Logical references keyed by secret placeholder name. */
  secretReferences: z.record(z.string().min(1), SecretRefSchema).optional(),
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  mode: z
    .string()
    .regex(/^[0-7]{3,4}$/)
    .optional(),
  /**
   * Numeric remote user ID of the written file.
   *
   * The owner is explicit: the file resource never leaves the file owned by
   * the SSH user, which would let a later reader or writer act on it under
   * the wrong identity.
   */
  owner: z.string().regex(/^[0-9]+$/),
  /** Numeric remote group ID of the written file. */
  group: z.string().regex(/^[0-9]+$/),
  /** Terraform-style guard honored by destroy; instance may raise it. */
  preventDestroy: z.boolean().optional(),
});

export const FileSpecSchema = z.union([
  fileMetadataSchema.extend({
    /** Exact desired UTF-8 content, optionally with {{secret:name}} placeholders. */
    content: z.string(),
  }),
  fileMetadataSchema.extend({
    /** UTF-8 source file relative to the repository's files/ directory. */
    sourcePath: RepoFilePathSchema,
  }),
]);

export type FileSpec = z.input<typeof FileSpecSchema>;

type FileMetadata = z.output<typeof fileMetadataSchema>;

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
  content: string,
  references: FileMetadata["secretReferences"],
): Promise<string> {
  if (references === undefined) return sha256(content);
  return await ctx.run("resolve-secret-content", async () =>
    sha256(
      await resolveSecretTemplate(content, references, (ref) =>
        secretStore.resolve(ref),
      ),
    ),
  );
}

async function remoteDigest(
  target: SshTarget,
  path: string,
): Promise<string | null> {
  const result = await target.exec({
    command: ["sha256sum", "--", path],
    okExitCodes: "any",
    timeoutSec: 60,
  });
  if (result.exitCode !== 0) return null;
  return result.stdout.trim().split(/\s+/)[0] ?? null;
}

async function remoteMetadata(
  target: SshTarget,
  path: string,
  spec: FileMetadata,
): Promise<{
  matches: boolean;
  observed: FileRefreshResult["observed"]["metadata"];
}> {
  const result = await target.exec({
    command: ["stat", "-c", "%a %u %g", "--", path],
    okExitCodes: "any",
    timeoutSec: 60,
  });
  if (result.exitCode !== 0) return { matches: false, observed: null };
  const [mode = "", owner = "", group = ""] = result.stdout.trim().split(/\s+/);
  const matches =
    (spec.mode === undefined ||
      Number.parseInt(mode, 8) === Number.parseInt(spec.mode, 8)) &&
    owner === spec.owner &&
    group === spec.group;
  return { matches, observed: { mode, owner, group } };
}

export const file = defineModel({
  name: "File",
  spec: FileSpecSchema,
  resolveSpec: async (ctx, spec) =>
    "sourcePath" in spec
      ? { ...spec, content: await readRepoFile(ctx, spec.sourcePath) }
      : spec,
  snapshotSpec: ({ content, ...spec }) => ({
    ...spec,
    contentDigest: sha256(content),
  }),
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.content]),

  refresh: {
    handler: async ({ ctx, key, spec }): Promise<FileRefreshResult> => {
      const target = sshTarget(ctx, spec.ssh);
      const wanted = await desiredDigest(
        ctx,
        spec.content,
        spec.secretReferences,
      );
      const digest = await remoteDigest(target, key);
      const metadata = await remoteMetadata(target, key, spec);
      return {
        converged: digest === wanted && metadata.matches,
        observed: { digest, metadata: metadata.observed },
      };
    },
  },

  apply: {
    handler: async ({ ctx, key, spec }): Promise<FileApplyResult> => {
      const path = key;
      const wanted = await desiredDigest(
        ctx,
        spec.content,
        spec.secretReferences,
      );
      const target = sshTarget(ctx, spec.ssh);
      const observed = await remoteDigest(target, path);
      const metadata = await remoteMetadata(target, path, spec);
      if (observed === wanted && metadata.matches) {
        return { changed: false, digest: wanted };
      }

      // The SSH model resolves any secret placeholders inside its run step,
      // stages the content, and installs it into place with its metadata.
      await target.writeFile({
        path,
        content: spec.content,
        secretReferences: spec.secretReferences,
        mode: spec.mode ?? "0644",
        owner: spec.owner,
        group: spec.group,
      });
      const digest = await remoteDigest(target, path);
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
        command: ["rm", "-f", "--", key],
      });
      return { destroyed: true };
    },
  },
});
