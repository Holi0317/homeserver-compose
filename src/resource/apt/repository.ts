import { createHash } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../runtime/model.ts";
import {
  FileIdentitySchema,
  file,
  identifyFile,
  removeFile,
} from "../file/service.ts";
import { sshProfileRegistry } from "../ssh/profiles.ts";
import { sshTarget, type SshTarget } from "../ssh/service.ts";

/**
 * Apt repository resource kind: converge one apt source in
 * /etc/apt/sources.list.d with its signing key. Port of the swamp-era
 * @adam/cfgmgmt/apt_repository model. Object key = the source file name
 * (without `.list`) the repository owns.
 *
 * The swamp workflow resolved the host's OS codename through a separate
 * cfgmgmt/exec data model and interpolated it with CEL. The port folds that
 * resolution into this kind: `{{codename}}` placeholders in uri, suite, and
 * key-URL fields are resolved from the host's /etc/os-release inside the
 * consuming run, so refresh and apply observe the same value the render used.
 */

const LIST_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const SIGNING_PATH_RE =
  /^\/(?:etc\/apt\/keyrings|usr\/share\/keyrings)\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:gpg|asc)$/;
const cleanupSpec = z.strictObject({
  ssh: z.string().min(1),
  identity: FileIdentitySchema,
});
const HTTP_URL_RE = /^https:\/\/\S+$/;
const SUITE_RE = /^[A-Za-z0-9._-]+$/;
const COMPONENT_RE = /^[a-z0-9][a-z0-9.+-]*$/i;
/** Only the codename placeholder is recognized; no secret placeholders. */
const UNKNOWN_PLACEHOLDER_RE = /\{\{(?!codename\}\})[A-Za-z0-9._-]+\}\}/;
const CODENAME_RE = /\{\{codename\}\}/g;

const HttpUrlSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (value) => HTTP_URL_RE.test(value) && !UNKNOWN_PLACEHOLDER_RE.test(value),
    "HTTPS URL (may use the {{codename}} placeholder)",
  );

/**
 * A suite is a valid distribution name once `{{codename}}` resolves; the
 * placeholder itself must be the only non-name content.
 */
const SuiteSchema = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => {
    if (UNKNOWN_PLACEHOLDER_RE.test(value)) return false;
    const stripped = value.replaceAll("{{codename}}", "");
    return stripped === "" ? value === "{{codename}}" : SUITE_RE.test(stripped);
  }, "invalid suite (may use the {{codename}} placeholder)");

export const AptRepositorySpecSchema = z.strictObject({
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  /** Source file name this repository owns, under /etc/apt/sources.list.d. */
  name: z.string().min(1).max(100).regex(LIST_NAME_RE),
  /** Repository URIs; each pairs with every suite. */
  uris: z.array(HttpUrlSchema).min(1).max(10),
  /** Suites (distributions); `{{codename}}` resolves from the host. */
  suites: z.array(SuiteSchema).min(1).max(10),
  /** Enabled components of every suite. */
  components: z
    .array(z.string().min(1).max(100).regex(COMPONENT_RE))
    .min(1)
    .max(20),
  /** Absolute path of the signing keyring the list entry refers to. */
  signedBy: z
    .string()
    .max(200)
    .regex(SIGNING_PATH_RE, "canonical APT signing keyring path"),
  /** HTTPS location of the armored signing key written to `signedBy`. */
  gpgKeyUrl: HttpUrlSchema,
  /** Header comment of the rendered list file; `{{codename}}` resolves. */
  comment: z
    .string()
    .min(1)
    .refine((value) => !/[\r\n]/.test(value), "single-line comment")
    .max(200)
    .refine(
      (value) => !UNKNOWN_PLACEHOLDER_RE.test(value),
      "comment may use the {{codename}} placeholder",
    )
    .optional(),
});

export type AptRepositorySpec = z.input<typeof AptRepositorySpecSchema>;

export interface AptRepositoryRefreshResult {
  converged: boolean;
  observed: {
    /** OS codename the placeholders resolved to. */
    codename: string;
    /** The list file exists on the host. */
    present: boolean;
    /** The list file byte-matches the rendered desired content. */
    contentMatch: boolean;
    /** Identity of the exact source list observed by File. */
    listIdentity: string | null;
    /** The keyring file exists. */
    keyringPresent: boolean;
  };
}

export interface AptRepositoryApplyResult {
  changed: boolean;
  /** `apt-get update` ran, because the list file or keyring changed. */
  aptUpdated: boolean;
  /** OS codename the placeholders resolved to. */
  codename: string;
  /** Digest of the rendered list content. */
  digest: string;
  listIdentity: string;
  listCreated: boolean;
  listPreviousIdentity: string | null;
}

export interface AptRepositoryResource {
  key: string;
  spec: AptRepositorySpec;
}

/** Absolute path of the owned source list on the host. */
export function listFilePath(spec: AptRepositorySpec): string {
  return sourcePath(spec.name);
}

function sourcePath(name: string): string {
  return `/etc/apt/sources.list.d/${name}.list`;
}

/** Resolve the codename placeholders of one field. */
function substitute(field: string, codename: string): string {
  return field.replaceAll(CODENAME_RE, codename);
}

/** Read the host's OS release codename. */
async function readCodename(
  target: SshTarget,
  fingerprint: string,
): Promise<string> {
  const result = await target.exec({
    command: {
      script: `. /etc/os-release && printf '%s' "$VERSION_CODENAME"`,
    },
    expectedHostKeyFingerprint: fingerprint,
    timeoutSec: 60,
  });
  const codename = result.stdout.trim();
  if (!SUITE_RE.test(codename)) {
    throw new TerminalError("/etc/os-release has no valid VERSION_CODENAME");
  }
  return codename;
}

/**
 * Render the desired list file. The byte format matches the swamp-era
 * @adam/cfgmgmt/apt_repository renders found on the host: one optional
 * comment header, then one `deb` line per uri and suite.
 */
function renderList(spec: AptRepositorySpec, codename: string): string {
  const lines: string[] = [];
  if (spec.comment !== undefined) {
    lines.push(`# ${substitute(spec.comment, codename)}`);
  }
  for (const uri of spec.uris) {
    for (const suite of spec.suites) {
      lines.push(
        `deb [signed-by=${spec.signedBy}] ${substitute(uri, codename)} ` +
          `${substitute(suite, codename)} ${spec.components.join(" ")}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Desired state for the File writer, pinned to the parent's resolved host. */
function sourceSpec(
  spec: { ssh: string; fingerprint: string },
  content: string,
) {
  return {
    ssh: spec.ssh,
    expectedHostKeyFingerprint: spec.fingerprint,
    content,
    owner: "0",
    group: "0",
    mode: "0644",
  };
}

/**
 * Download the signing key into the keyring path. The intermediate temp file
 * keeps a failed download from replacing a working keyring.
 */
async function installKeyring(
  target: SshTarget,
  spec: AptRepositorySpec,
  codename: string,
  fingerprint: string,
): Promise<void> {
  await target.exec({
    command: {
      script:
        `t=$(mktemp) && curl -fsSL "$KEY_URL" -o "$t" && ` +
        `install -o 0 -g 0 -m 0644 "$t" "$KEYRING" && rm -f "$t"`,
    },
    shell: {
      env: {
        KEY_URL: substitute(spec.gpgKeyUrl, codename),
        KEYRING: spec.signedBy,
      },
    },
    timeoutSec: 120,
    expectedHostKeyFingerprint: fingerprint,
  });
}

export const aptRepository = defineModel({
  name: "AptRepository",
  spec: AptRepositorySpecSchema,
  resolveSpec: async (ctx, spec) => {
    if (ctx.key !== spec.name) {
      throw new TerminalError(
        "APT repository key must match the source list name",
      );
    }
    const target = await ctx.run("resolve-apt-repository-target", () => {
      try {
        const ssh = spec.ssh ?? sshProfileRegistry.defaultName();
        return {
          ssh,
          fingerprint: sshProfileRegistry.resolve(ssh).hostKeyFingerprint,
        };
      } catch (error) {
        throw new TerminalError(modelErrorMessage(error));
      }
    });
    return { ...spec, ...target };
  },
  snapshotSpec: ({ fingerprint: _fingerprint, ...spec }) => spec,
  snapshotError: (error) => modelErrorMessage(error),

  refresh: {
    handler: async ({ ctx, spec }): Promise<AptRepositoryRefreshResult> => {
      const target = sshTarget(ctx, spec.ssh);
      const codename = await readCodename(target, spec.fingerprint);
      const desired = renderList(spec, codename);
      const list = await ctx.objectClient(file, listFilePath(spec)).refresh({
        spec: sourceSpec(spec, desired),
      });
      const keyringPresent =
        (await identifyFile(ctx, spec.signedBy, spec)) !== null;
      return {
        converged: list.converged && keyringPresent,
        observed: {
          codename,
          present: list.observed.identity !== null,
          contentMatch:
            list.observed.digest ===
            createHash("sha256").update(desired).digest("hex"),
          listIdentity: list.observed.identity,
          keyringPresent,
        },
      };
    },
  },

  apply: {
    handler: async ({
      ctx,
      spec,
      managedBinding,
    }): Promise<AptRepositoryApplyResult> => {
      const target = sshTarget(ctx, spec.ssh);
      const path = listFilePath(spec);
      const writer = ctx.objectClient(file, path);
      if (await writer.ownershipStatus()) {
        throw new TerminalError("APT source list is claimed by the File model");
      }
      if (await ctx.objectClient(file, spec.signedBy).ownershipStatus()) {
        throw new TerminalError(
          "APT signing keyring is claimed by the File model",
        );
      }
      // Inspect both paths before installing the key. File refuses symlinks,
      // nonregular files and hard links, including in its later source write.
      const expectedIdentity = await identifyFile(ctx, path, spec);
      if (
        managedBinding !== undefined &&
        expectedIdentity !== null &&
        expectedIdentity !== cleanupSpec.parse(managedBinding).identity
      ) {
        throw new TerminalError("APT source list incarnation changed");
      }
      const keyring = await identifyFile(ctx, spec.signedBy, spec);
      const codename = await readCodename(target, spec.fingerprint);
      const desired = renderList(spec, codename);
      // Keep the existing key rotation behavior without recording ownership
      // of this potentially shared keyring.
      await installKeyring(target, spec, codename, spec.fingerprint);
      const outcome = await writer.apply({
        spec: sourceSpec(spec, desired),
        expectedIdentity,
      });
      const changed = outcome.changed || keyring === null;
      if (changed) {
        await target.exec({
          command: { script: `apt-get update` },
          expectedHostKeyFingerprint: spec.fingerprint,
          timeoutSec: 600,
        });
      }
      return {
        changed,
        aptUpdated: changed,
        codename,
        digest: createHash("sha256").update(desired).digest("hex"),
        listIdentity: outcome.identity,
        listCreated: outcome.created,
        listPreviousIdentity: expectedIdentity,
      };
    },
  },

  ownership: {
    target: ({ fingerprint }) => fingerprint,
    destroySpec: cleanupSpec,
    check: async ({ ctx, spec, destroySpec }) => {
      const identity = await identifyFile(ctx, listFilePath(spec), spec);
      if (identity !== null && identity !== destroySpec.identity) {
        throw new TerminalError("APT source list incarnation changed");
      }
    },
    bind: ({ spec, applied, refreshed, previous }) =>
      applied.listIdentity === refreshed.observed.listIdentity &&
      (applied.listCreated ||
        (previous.kind === "owned" &&
          previous.destroySpec.identity === applied.listPreviousIdentity))
        ? {
            kind: "owned",
            destroySpec: { ssh: spec.ssh, identity: applied.listIdentity },
          }
        : { kind: "unknown" },
    destroy: async ({ ctx, key, target, spec }) => {
      if (!LIST_NAME_RE.test(key) || key.length > 100) {
        return { outcome: "blocked", reason: "invalid APT source list name" };
      }
      const path = sourcePath(key);
      if (await ctx.objectClient(file, path).ownershipStatus()) {
        return {
          outcome: "blocked",
          reason: "APT source list is claimed by the File model",
        };
      }
      return removeFile(ctx, path, target, spec);
    },
  },
});
