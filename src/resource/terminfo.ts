import { createHash } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../lib/model.ts";
import { readRepoFile, RepoFilePathSchema } from "../lib/repo-file.ts";
import { sshTarget, type SshTarget } from "./ssh.ts";

/**
 * Terminfo entry resource kind: converge one compiled terminfo entry on the
 * host. Port of the swamp-era pair of models (a `@swamp/ssh` file copy plus
 * an `@adam/cfgmgmt/exec` tic script): the checked-in terminfo source is
 * piped over the SSH transport into `tic` inside the consuming run, so no
 * staging file is left behind and the only converged host state is the
 * compiled entry itself. Object key = the terminfo entry name.
 */

const EntryNameSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
    "Terminfo entry names contain only letters, digits, dots, hyphens, and underscores",
  );

const terminfoTargetSchema = z.strictObject({
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
});

export const TerminfoSpecSchema = z.union([
  terminfoTargetSchema.extend({
    /** Terminfo source text compiled into /usr/share/terminfo by `tic -x`. */
    source: z.string().min(1),
  }),
  terminfoTargetSchema.extend({ sourcePath: RepoFilePathSchema }),
]);

/** Validate the entry name carried by the object key. */
function entryName(key: string): string {
  const parsed = EntryNameSchema.safeParse(key);
  if (!parsed.success) {
    throw new TerminalError(
      `invalid terminfo entry name '${key}': ${parsed.error.issues[0]?.message ?? "invalid"}`,
    );
  }
  return parsed.data;
}

/** SHA-256 of the terminfo source, for the safe spec snapshot. */
function digestOf(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}
export type TerminfoSpec = z.input<typeof TerminfoSpecSchema>;

export interface TerminfoRefreshResult {
  converged: boolean;
  observed: {
    /** The entry resolves on the host (`infocmp` finds it). */
    installed: boolean;
  };
}

export interface TerminfoApplyResult {
  changed: boolean;
}

export interface TerminfoResource {
  key: string;
  spec: TerminfoSpec;
}

/** Probe whether the entry resolves on the host. */
async function probeEntry(target: SshTarget, entry: string): Promise<boolean> {
  const result = await target.exec({
    command: ["infocmp", "-x", entry],
    okExitCodes: "any",
    timeoutSec: 60,
  });
  return result.exitCode === 0;
}

/**
 * Compile the source into the system terminfo directory. The stdin payload
 * lands in a private temp file that the script removes either way, so the
 * apply leaves no residue beyond the compiled entry.
 */
async function compileEntry(
  target: SshTarget,
  entry: string,
  source: string,
): Promise<void> {
  await target.pipeExec({
    command: {
      script:
        `t=$(mktemp) && cat > "$t" && tic -x -o /usr/share/terminfo "$t"; ` +
        `rc=$?; rm -f "$t"; exit $rc`,
    },
    localPrefix: { text: source },
    timeoutSec: 60,
  });
}

export const terminfo = defineModel({
  name: "Terminfo",
  spec: TerminfoSpecSchema,
  snapshotSpec: (spec) => {
    if ("sourcePath" in spec) return spec;
    const { source, ...safeSpec } = spec;
    return { ...safeSpec, sourceDigest: digestOf(source) };
  },
  snapshotError: (error, spec) =>
    modelErrorMessage(error, ["source" in spec ? spec.source : undefined]),

  refresh: {
    handler: async ({ ctx, key, spec }): Promise<TerminfoRefreshResult> => {
      const entry = entryName(key);
      const target = sshTarget(ctx, spec.ssh);
      const installed = await probeEntry(target, entry);
      return { converged: installed, observed: { installed } };
    },
  },

  apply: {
    handler: async ({ ctx, key, spec }): Promise<TerminfoApplyResult> => {
      const entry = entryName(key);
      const target = sshTarget(ctx, spec.ssh);
      const installed = await probeEntry(target, entry);
      if (installed) return { changed: false };
      const source =
        "sourcePath" in spec
          ? await readRepoFile(ctx, spec.sourcePath)
          : spec.source;
      await compileEntry(target, entry, source);
      return { changed: true };
    },
  },
});
