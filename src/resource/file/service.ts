import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import {
  defineModel,
  modelErrorMessage,
  type ModelContext,
} from "../../runtime/model.ts";
import type { DestroyResult } from "../../runtime/ownership.ts";
import { SecretRefSchema, secretStore } from "../../secrets/store.ts";
import { resolveSecretTemplate } from "../../template/render.ts";
import { sshProfileRegistry } from "../ssh/profiles.ts";
import { sshTarget, type SshExecArgs } from "../ssh/service.ts";
import { readRepoFile, RepoFilePathSchema } from "./repo-file.ts";
/**
 * File resource kind: converge a file's content on the host. Replaces the
 * swamp remote-ssh uploadFile activity. Object key = remote path.
 * Status convention: apply/refresh return digests; secret-bearing content is
 * represented by references in the spec and resolved only inside SSH run steps.
 */

const PREVENT_DESTROY_DEFAULT = false;

const operation = readFileSync(
  new URL("./file-operation.py", import.meta.url),
  "utf8",
);
export const FileIdentitySchema = z.string().regex(/^\d+:\d+:\d+$/);
const metadata = z.strictObject({
  mode: z.string(),
  owner: z.string(),
  group: z.string(),
});
const probeResult = z.strictObject({
  file: z
    .strictObject({
      identity: FileIdentitySchema,
      digest: z.string().regex(/^[a-f0-9]{64}$/),
      metadata,
    })
    .nullable(),
});
const writeResult = z.strictObject({
  file: z.strictObject({ identity: FileIdentitySchema }),
});
const identityResult = writeResult.extend({
  file: writeResult.shape.file.nullable(),
});
const blockedResult = z.strictObject({
  outcome: z.literal("blocked"),
  reason: z.string(),
});
const removeResult = z.union([
  blockedResult,
  z.strictObject({ outcome: z.enum(["removed", "alreadyAbsent"]) }),
]);
const cleanupSpec = z.strictObject({
  ssh: z.string().min(1),
  identity: FileIdentitySchema,
});

function command(
  key: string,
  fingerprint: string,
  action: string,
  env?: Record<string, string>,
): SshExecArgs {
  return {
    command: ["python3", "-c", operation],
    shell: { env: { FILE_PATH: key, ACTION: action, ...env } },
    expectedHostKeyFingerprint: fingerprint,
    timeoutSec: 60,
  };
}

function readResult<T extends z.ZodType>(
  schema: T,
  stdout: string,
): z.output<T> {
  const result: unknown = JSON.parse(stdout);
  const blocked = blockedResult.safeParse(result);
  if (blocked.success) throw new TerminalError(blocked.data.reason);
  return schema.parse(result);
}

async function resolveTarget(ctx: ModelContext, profile?: string) {
  return await ctx.run("resolve-file-target", () => {
    try {
      const ssh = profile ?? sshProfileRegistry.defaultName();
      return {
        ssh,
        fingerprint: sshProfileRegistry.resolve(ssh).hostKeyFingerprint,
      };
    } catch (error) {
      throw new TerminalError(modelErrorMessage(error));
    }
  });
}

const fileMetadataSchema = z.strictObject({
  /** Logical references keyed by secret placeholder name. */
  secretReferences: z.record(z.string().min(1), SecretRefSchema).optional(),
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  /** Guard internal writes against a profile remap after resolving the parent target. */
  expectedHostKeyFingerprint: z.string().min(1).optional(),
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
    identity: string | null;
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
  identity: string;
  created: boolean;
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

async function probe(
  ctx: restate.ObjectContext,
  key: string,
  spec: { ssh: string; fingerprint: string },
) {
  const result = await sshTarget(ctx, spec.ssh).exec(
    command(key, spec.fingerprint, "probe"),
  );
  return readResult(probeResult, result.stdout).file;
}

function matches(
  actual: z.output<typeof metadata>,
  spec: FileMetadata,
): boolean {
  return (
    (spec.mode === undefined ||
      Number.parseInt(actual.mode, 8) === Number.parseInt(spec.mode, 8)) &&
    actual.owner === spec.owner &&
    actual.group === spec.group
  );
}

export async function identifyFile(
  ctx: restate.ObjectContext,
  key: string,
  spec: { ssh: string; fingerprint: string },
): Promise<string | null> {
  const result = await sshTarget(ctx, spec.ssh).exec(
    command(key, spec.fingerprint, "identify"),
  );
  return readResult(identityResult, result.stdout).file?.identity ?? null;
}

export async function removeFile(
  ctx: restate.ObjectContext,
  key: string,
  fingerprint: string,
  spec: z.output<typeof cleanupSpec>,
): Promise<DestroyResult> {
  const result = await sshTarget(ctx, spec.ssh).exec(
    command(key, fingerprint, "remove", { IDENTITY: spec.identity }),
  );
  const parsed = removeResult.parse(JSON.parse(result.stdout));
  return parsed.outcome === "blocked" ? parsed : { outcome: parsed.outcome };
}

export const file = defineModel({
  name: "File",
  spec: FileSpecSchema,
  resolveSpec: async (ctx, spec) => {
    const target = await resolveTarget(ctx, spec.ssh);
    if (
      spec.expectedHostKeyFingerprint !== undefined &&
      spec.expectedHostKeyFingerprint !== target.fingerprint
    ) {
      throw new TerminalError(
        "File profile no longer resolves to the expected host",
      );
    }
    const content =
      "sourcePath" in spec
        ? await readRepoFile(ctx, spec.sourcePath)
        : spec.content;
    return { ...spec, ...target, content };
  },
  snapshotSpec: ({
    content,
    fingerprint: _fingerprint,
    expectedHostKeyFingerprint: _expected,
    ...spec
  }) => ({
    ...spec,
    contentDigest: sha256(content),
  }),
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.content]),

  refresh: {
    handler: async ({ ctx, key, spec }): Promise<FileRefreshResult> => {
      const wanted = await desiredDigest(
        ctx,
        spec.content,
        spec.secretReferences,
      );
      const observed = await probe(ctx, key, spec);
      return {
        converged:
          observed !== null &&
          observed.digest === wanted &&
          matches(observed.metadata, spec),
        observed: observed ?? { digest: null, identity: null, metadata: null },
      };
    },
  },

  apply: {
    args: z.strictObject({
      expectedIdentity: FileIdentitySchema.nullable().optional(),
    }),
    handler: async ({
      ctx,
      key,
      spec,
      args,
      managedBinding,
      createOnly,
    }): Promise<FileApplyResult> => {
      const before = await probe(ctx, key, spec);
      const identity = before?.identity ?? null;
      if (createOnly && before)
        throw new TerminalError(
          "file appeared after verifying handoff absence",
        );
      if (
        args.expectedIdentity !== undefined &&
        args.expectedIdentity !== identity
      ) {
        throw new TerminalError("file incarnation changed");
      }
      if (
        managedBinding !== undefined &&
        before &&
        cleanupSpec.parse(managedBinding).identity !== before.identity
      ) {
        throw new TerminalError("file incarnation changed");
      }
      const wanted = await desiredDigest(
        ctx,
        spec.content,
        spec.secretReferences,
      );
      if (before?.digest === wanted && matches(before.metadata, spec)) {
        return {
          changed: false,
          digest: wanted,
          identity: before.identity,
          created: false,
        };
      }
      const result = await sshTarget(ctx, spec.ssh).pipeExec({
        ...command(key, spec.fingerprint, "write", {
          IDENTITY: before?.identity ?? "",
          MODE: spec.mode ?? "0644",
          OWNER: spec.owner,
          GROUP: spec.group,
        }),
        localPrefix: {
          text: spec.content,
          secretReferences: spec.secretReferences,
        },
      });
      const { file } = readResult(writeResult, result.stdout);
      const observed = await probe(ctx, key, spec);
      if (observed?.digest !== wanted || observed.identity !== file.identity) {
        throw new Error(`File ${key} did not match the uploaded file`);
      }
      return {
        changed: true,
        digest: wanted,
        identity: file.identity,
        created: before === null,
      };
    },
  },
  ownership: {
    target: ({ fingerprint }) => fingerprint,
    destroySpec: cleanupSpec,
    protect: ({ preventDestroy }) => preventDestroy ?? PREVENT_DESTROY_DEFAULT,
    checkHandoffAbsent: async (ctx, spec) =>
      (await identifyFile(ctx, ctx.key, spec)) === null,
    check: async ({ ctx, key, spec, destroySpec }) => {
      const observed = await probe(ctx, key, spec);
      if (observed && observed.identity !== destroySpec.identity) {
        throw new TerminalError("file incarnation changed");
      }
    },
    bind: ({ spec, applied, refreshed, previous }) =>
      applied.identity === refreshed.observed.identity &&
      (applied.created || previous.kind === "owned")
        ? {
            kind: "owned",
            destroySpec: { ssh: spec.ssh, identity: applied.identity },
          }
        : { kind: "unknown" },
    destroy: ({ ctx, key, target, spec }) => removeFile(ctx, key, target, spec),
  },

  destroy: {
    handler: async ({ ctx, key, spec }): Promise<{ destroyed: boolean }> => {
      const observed = await probe(ctx, key, spec);
      if (observed) {
        const result = await removeFile(ctx, key, spec.fingerprint, {
          ssh: spec.ssh,
          identity: observed.identity,
        });
        if (result.outcome === "blocked")
          throw new TerminalError(result.reason);
      }
      return { destroyed: true };
    },
  },
  validateDestroy: ({ key, spec }) => {
    if (spec.preventDestroy ?? PREVENT_DESTROY_DEFAULT) {
      throw new TerminalError(`destroy prevented for ${key}`);
    }
  },
});
