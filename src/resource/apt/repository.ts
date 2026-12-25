import { createHash } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../runtime/model.ts";
import { sshTarget, type SshTarget } from "../ssh/service.ts";
import { file } from "../file/service.ts";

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
    .min(1)
    .max(200)
    .regex(/^\/\S+$/),
  /** HTTPS location of the armored signing key written to `signedBy`. */
  gpgKeyUrl: HttpUrlSchema,
  /** Header comment of the rendered list file; `{{codename}}` resolves. */
  comment: z
    .string()
    .min(1)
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
}

export interface AptRepositoryResource {
  key: string;
  spec: AptRepositorySpec;
}

/** Absolute path of the owned source list on the host. */
export function listFilePath(spec: AptRepositorySpec): string {
  return `/etc/apt/sources.list.d/${spec.name}.list`;
}

/** Resolve the codename placeholders of one field. */
function substitute(field: string, codename: string): string {
  return field.replaceAll(CODENAME_RE, codename);
}

/** Read the host's OS release codename. */
async function readCodename(target: SshTarget): Promise<string> {
  const result = await target.exec({
    command: {
      script: `. /etc/os-release && printf '%s' "$VERSION_CODENAME"`,
    },
    timeoutSec: 60,
  });
  const codename = result.stdout.trim();
  if (codename === "") {
    throw new TerminalError(
      "/etc/os-release does not define VERSION_CODENAME; the repository " +
        "spec cannot resolve its {{codename}} placeholders",
    );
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

interface ObservedList {
  present: boolean;
  contentMatch: boolean;
  keyringPresent: boolean;
}

async function observeList(
  target: SshTarget,
  spec: AptRepositorySpec,
  desired: string,
): Promise<ObservedList> {
  const existing = await target.exec({
    command: ["cat", listFilePath(spec)],
    okExitCodes: "any",
    timeoutSec: 60,
  });
  const keyring = await target.exec({
    command: ["test", "-f", spec.signedBy],
    okExitCodes: "any",
    timeoutSec: 60,
  });
  return {
    present: existing.exitCode === 0,
    contentMatch: existing.exitCode === 0 && existing.stdout === desired,
    keyringPresent: keyring.exitCode === 0,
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
  });
}

export const aptRepository = defineModel({
  name: "AptRepository",
  spec: AptRepositorySpecSchema,
  snapshotSpec: (spec) => ({ ...spec }),
  snapshotError: (error) => modelErrorMessage(error),

  refresh: {
    handler: async ({ ctx, spec }): Promise<AptRepositoryRefreshResult> => {
      const target = sshTarget(ctx, spec.ssh);
      const codename = await readCodename(target);
      const desired = renderList(spec, codename);
      const observed = await observeList(target, spec, desired);
      return {
        converged: observed.contentMatch && observed.keyringPresent,
        observed: { codename, ...observed },
      };
    },
  },

  apply: {
    handler: async ({ ctx, spec }): Promise<AptRepositoryApplyResult> => {
      const target = sshTarget(ctx, spec.ssh);
      const codename = await readCodename(target);
      const desired = renderList(spec, codename);
      const before = await observeList(target, spec, desired);
      // The key download is unconditional: it self-heals a rotated key that
      // the existence probe cannot see. The list file only rewrites on drift.
      await installKeyring(target, spec, codename);
      const outcome = await ctx.objectClient(file, listFilePath(spec)).apply({
        spec: {
          ssh: spec.ssh,
          content: desired,
          owner: "0",
          group: "0",
          mode: "0644",
        },
      });
      const changed = outcome.changed || !before.keyringPresent;
      if (changed) {
        await target.exec({
          command: { script: `apt-get update` },
          timeoutSec: 600,
        });
      }
      return {
        changed,
        aptUpdated: changed,
        codename,
        digest: createHash("sha256").update(desired).digest("hex"),
      };
    },
  },
});
