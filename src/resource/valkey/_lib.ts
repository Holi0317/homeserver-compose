import { createHash } from "node:crypto";
import * as z from "zod";
import type { ExclusiveHandlerContext } from "../../lib/model.ts";
import { sshTarget, type SshExecResult, type SshTarget } from "../ssh.ts";

/**
 * Valkey ACL plumbing, ported from the swamp-era
 * extensions/models/valkey/_lib.ts. Commands run inside the managed
 * container over its container-local Unix socket; the admin credential is
 * resolved from 1Password inside the SSH model and travels as stdin, so
 * neither a journaled invocation input nor a remote argv carries its value.
 */

export const ValkeyTargetSpecSchema = z.strictObject({
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  /** Per-command timeout passed to the SSH model. */
  timeoutSeconds: z.number().int().positive().default(120),
  /** Name of the running Valkey container. */
  containerName: z.string().min(1).default("valkey"),
});

export type ValkeyTargetSpec = z.input<typeof ValkeyTargetSpecSchema>;

/** Path of the management Unix socket inside the Valkey container. */
export const VALKEY_SOCKET = "/data/valkey.sock";

/** Quote a string for safe use as a single literal POSIX shell word. */
export function shlexQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Hex-encoded SHA-256 digest of a password, for `#<hash>` ACL rules. */
export function sha256Hex(password: string): string {
  return createHash("sha256").update(password, "utf8").digest("hex");
}

export interface AclUser {
  name: string;
  on: boolean;
  nopass: boolean;
  passwordHashes: string[];
  keys: string[];
  channels: string[];
  commands: string[];
  selectors: string[];
}

/** Parse one `ACL LIST` rule line into its structural parts.
 *
 * Tokens are grouped by prefix: flags (`on`, `off`, `nopass`), passwords
 * (`#hash`), key patterns (`~pat` and `%R~`-style), channel patterns
 * (`&pat`), command rules (`+rule`, `-rule`), and inline selectors (`(...)`).
 */
export function parseAclRule(name: string, line: string): AclUser {
  const tokens = line.trim().split(/\s+/);
  if (tokens[0] !== "user" || tokens[1] !== name) {
    throw new Error(`ACL LIST line does not describe user ${name}`);
  }
  const user: AclUser = {
    name,
    on: false,
    nopass: false,
    passwordHashes: [],
    keys: [],
    channels: [],
    commands: [],
    selectors: [],
  };
  for (const token of tokens.slice(2)) {
    if (token === "on") user.on = true;
    else if (token === "off") user.on = false;
    else if (token === "nopass") user.nopass = true;
    else if (token.startsWith("#")) user.passwordHashes.push(token.slice(1));
    else if (token.startsWith("~") || token.startsWith("%")) {
      user.keys.push(token);
    } else if (token.startsWith("&")) user.channels.push(token);
    else if (token.startsWith("+") || token.startsWith("-")) {
      user.commands.push(token);
    } else if (token.startsWith("(")) user.selectors.push(token);
    // Unknown flag words (e.g. sanitize-payload) carry no desired-state
    // meaning for this model and are ignored.
  }
  return user;
}

/** Extract a user rule line from `ACL LIST --raw` output. */
export function parseAclList(stdout: string, name: string): AclUser | null {
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    const tokens = trimmed.split(/\s+/);
    if (tokens[0] === "user" && tokens[1] === name) {
      return parseAclRule(name, trimmed);
    }
  }
  return null;
}

function sorted(value: string[]): string[] {
  return [...value].sort();
}

/** Build `ACL SETUSER` directives converging the observed user to the
 * desired state. Returns an empty array when no drift exists.
 */
export function aclSetUserDirectives(
  desired: {
    on: boolean;
    passwordHash: string | null;
    keys: string[];
    channels: string[];
    commands: string[];
  },
  observed: AclUser | null,
): string[] {
  const directives: string[] = [];
  if (observed === null) {
    directives.push(desired.on ? "on" : "off");
    if (desired.passwordHash !== null) {
      directives.push(`#${desired.passwordHash}`);
    } else {
      directives.push("nopass");
    }
    directives.push(...desired.keys, ...desired.channels, ...desired.commands);
    return directives;
  }
  if (observed.on !== desired.on) {
    directives.push(desired.on ? "on" : "off");
  }
  const passwordDrift =
    desired.passwordHash === null
      ? observed.passwordHashes.length > 0 || observed.nopass !== true
      : observed.nopass === true ||
        !observed.passwordHashes.includes(desired.passwordHash) ||
        observed.passwordHashes.length !== 1;
  if (passwordDrift) {
    directives.push("resetpass");
    if (desired.passwordHash === null) directives.push("nopass");
    else directives.push(`#${desired.passwordHash}`);
  }
  if (sorted(observed.keys).join("|") !== sorted(desired.keys).join("|")) {
    directives.push("resetkeys", ...desired.keys);
  }
  if (
    sorted(observed.channels).join("|") !== sorted(desired.channels).join("|")
  ) {
    directives.push("resetchannels", ...desired.channels);
  }
  if (
    sorted(observed.commands).join("|") !== sorted(desired.commands).join("|")
  ) {
    directives.push("-@all", ...desired.commands);
  }
  if (observed.selectors.length > 0) {
    directives.push("clearselectors");
  }
  return directives;
}

/** Run an ACL command inside the managed Valkey container.
 *
 * valkey-cli does not always exit non-zero on error replies — an `(error)`
 * or `NOAUTH` reply on stdout is treated as a failure as well. The command
 * authenticates as the admin user over the container-local Unix socket; the
 * credential is piped through stdin and never crosses a remote argv.
 */
export async function execAcl(
  ctx: ExclusiveHandlerContext,
  target: {
    ssh?: string;
    timeoutSeconds?: number;
    containerName?: string;
    adminPasswordOpReference: string;
  },
  args: string[],
): Promise<SshExecResult> {
  const ssh: SshTarget = sshTarget(ctx, target.ssh);
  const script = [
    "v=$(cat);",
    "podman",
    "exec",
    shlexQuote(target.containerName ?? "valkey"),
    "valkey-cli",
    "-s",
    shlexQuote(VALKEY_SOCKET),
    "--no-auth-warning",
    '-a "$v"',
    "--raw",
    ...args.map(shlexQuote),
  ].join(" ");
  const result = await ssh.pipeExec({
    localPrefix: {
      text: "{{secret:adminPassword}}",
      secretReferences: { adminPassword: target.adminPasswordOpReference },
    },
    command: { script },
    timeoutSec: target.timeoutSeconds ?? 120,
  });
  const reply = result.stdout.trimStart();
  const failed =
    result.exitCode !== 0 ||
    reply.startsWith("(error)") ||
    reply.startsWith("NOAUTH");
  if (failed) {
    throw new Error(
      `Valkey command failed (${args.join(" ")}): ${[
        result.stderr.trim(),
        result.stdout.trim(),
      ]
        .filter(Boolean)
        .join(" | ")}`,
    );
  }
  return result;
}
