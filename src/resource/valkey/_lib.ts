import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import type { ExclusiveHandlerContext } from "../../runtime/model.ts";
import { sshProfileRegistry } from "../ssh/profiles.ts";
import { sshTarget } from "../ssh/service.ts";

/** Valkey ACLs are managed over the container-local Unix socket. */

export const ValkeyTargetSpecSchema = z.strictObject({
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  /** Per-command timeout passed to the SSH model. */
  timeoutSeconds: z.number().int().positive().default(120),
  /** Name of the running Valkey container. */
  containerName: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/)
    .default("valkey"),
});

const VALKEY_SOCKET = "/data/valkey.sock";

export interface ResolvedValkeyTarget {
  ssh: string;
  hostKeyFingerprint: string;
  podmanUser: string;
}

export async function resolveValkeyTarget(
  ctx: ExclusiveHandlerContext,
  profile?: string,
): Promise<ResolvedValkeyTarget> {
  return await ctx.run("resolve-valkey-target", () => {
    try {
      const ssh = profile ?? sshProfileRegistry.defaultName();
      const { hostKeyFingerprint, user, sudo } =
        sshProfileRegistry.resolve(ssh);
      return {
        ssh,
        hostKeyFingerprint,
        podmanUser: sudo ? "root" : user,
      };
    } catch (error) {
      throw new TerminalError(
        error instanceof Error
          ? error.message
          : "Cannot resolve Valkey SSH target",
      );
    }
  });
}

type ValkeyTarget = ResolvedValkeyTarget & {
  containerName: string;
  timeoutSeconds: number;
  adminSecretRef: string;
};

export function valkeyUserIdentity(
  spec: ValkeyTarget & { userName: string },
): string {
  // Aliases of the same SSH host and Podman store address the same instance.
  return JSON.stringify([
    spec.hostKeyFingerprint,
    spec.podmanUser,
    spec.containerName,
    VALKEY_SOCKET,
    spec.userName,
  ]);
}

const AclUserSchema = z.strictObject({
  on: z.boolean(),
  nopass: z.boolean(),
  passwordCount: z.int().nonnegative(),
  passwordMatches: z.boolean(),
  keys: z.array(z.string()),
  channels: z.array(z.string()),
  commands: z.array(z.string()),
  hasSelectors: z.boolean(),
});

export type AclUser = z.infer<typeof AclUserSchema>;

function sameRules(actual: string[], desired: string[]): boolean {
  if (actual.length !== desired.length) return false;
  const sortedDesired = desired.toSorted();
  return actual
    .toSorted()
    .every((rule, index) => rule === sortedDesired[index]);
}

/** Build ACL SETUSER rules without loading or returning any password material. */
export function aclSetUserDirectives(
  desired: {
    enabled: boolean;
    secretRef?: string;
    keyPatterns: string[];
    channelPatterns: string[];
    commands: string[];
  },
  observed: AclUser | null,
): { rules: string[]; updatePassword: boolean } {
  const rules: string[] = [];
  const wantsPassword = desired.secretRef !== undefined;
  if (observed === null) {
    rules.push(desired.enabled ? "on" : "off");
    if (!wantsPassword) rules.push("nopass");
    rules.push(
      ...desired.keyPatterns,
      ...desired.channelPatterns,
      ...desired.commands,
    );
    return { rules, updatePassword: wantsPassword };
  }
  if (observed.on !== desired.enabled) {
    rules.push(desired.enabled ? "on" : "off");
  }
  const passwordDrift = wantsPassword
    ? observed.nopass ||
      !observed.passwordMatches ||
      observed.passwordCount !== 1
    : observed.passwordCount > 0 || !observed.nopass;
  if (passwordDrift) {
    rules.push("resetpass");
    if (!wantsPassword) rules.push("nopass");
  }
  if (!sameRules(observed.keys, desired.keyPatterns)) {
    rules.push("resetkeys", ...desired.keyPatterns);
  }
  if (!sameRules(observed.channels, desired.channelPatterns)) {
    rules.push("resetchannels", ...desired.channelPatterns);
  }
  if (!sameRules(observed.commands, desired.commands)) {
    rules.push("-@all", ...desired.commands);
  }
  if (observed.hasSelectors) rules.push("clearselectors");
  return { rules, updatePassword: wantsPassword && passwordDrift };
}

// Only the remote script sees ACL password verifiers. Secret templates travel
// through stdin, and valkey-cli receives a new verifier via its last stdin arg.
const ACL_SCRIPT = `import hashlib
import json
import os
import pwd
import subprocess
import sys

def main():
    container, podman_user, socket, has_password, args = json.loads(os.environ["VALKEY_ACL_REQUEST"])
    if pwd.getpwuid(os.geteuid()).pw_name != podman_user:
        sys.exit("Podman execution user changed")

    data = sys.stdin.buffer.read()
    if data.count(b"\\0") != int(has_password):
        sys.exit("Invalid Valkey credential input")
    admin, _, password = data.partition(b"\\0")
    env = {**os.environb, b"VALKEYCLI_AUTH": admin}
    digest = hashlib.sha256(password).hexdigest() if has_password else None
    operation = args[0]
    verifier = ("#" + digest).encode() if operation == "SETUSER" and digest is not None else None
    cli = ["podman", "exec", "-i", "--env=VALKEYCLI_AUTH", "--", container,
           "valkey-cli", "-s", socket, "--user", "default", "--json", "-e"]
    if verifier is not None:
        cli.append("-x")
    result = subprocess.run(cli + ["ACL"] + args, input=verifier, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True)
    reply = json.loads(result.stdout)
    if operation == "GETUSER":
        if reply is None:
            print("null")
            return
        print(json.dumps({
            "on": "on" in reply["flags"],
            "nopass": "nopass" in reply["flags"],
            "passwordCount": len(reply["passwords"]),
            "passwordMatches": digest in reply["passwords"],
            "keys": reply["keys"].split(),
            "channels": reply["channels"].split(),
            "commands": reply["commands"].split(),
            "hasSelectors": bool(reply["selectors"]),
        }))
    elif operation == "DELUSER":
        if type(reply) is not int or reply not in (0, 1):
            sys.exit("Invalid Valkey ACL deletion reply")
    elif reply != "OK":
        sys.exit("Invalid Valkey ACL mutation reply")

try:
    main()
except (OSError, ValueError, TypeError, KeyError, subprocess.CalledProcessError):
    sys.exit("Valkey ACL command failed")
`;

export async function execAcl(
  ctx: ExclusiveHandlerContext,
  target: ValkeyTarget,
  args: ["GETUSER" | "SETUSER" | "SAVE" | "DELUSER", ...string[]],
  passwordRef?: string,
): Promise<string> {
  const message = `Valkey ACL ${args[0]} failed`;
  const distinctPassword =
    passwordRef !== undefined && passwordRef !== target.adminSecretRef;
  const passwordInput =
    passwordRef === undefined
      ? ""
      : `\0{{secret:${distinctPassword ? "password" : "admin"}}}`;
  try {
    const result = await sshTarget(ctx, target.ssh).pipeExec({
      localPrefix: {
        text: `{{secret:admin}}${passwordInput}`,
        secretReferences: {
          admin: target.adminSecretRef,
          ...(distinctPassword && { password: passwordRef }),
        },
      },
      command: { script: ACL_SCRIPT },
      shell: {
        shell: "python",
        env: {
          VALKEY_ACL_REQUEST: JSON.stringify([
            target.containerName,
            target.podmanUser,
            VALKEY_SOCKET,
            passwordRef !== undefined,
            args,
          ]),
        },
      },
      timeoutSec: target.timeoutSeconds,
      expectedHostKeyFingerprint: target.hostKeyFingerprint,
    });
    if (result.exitCode === 0) return result.stdout;
  } catch (error) {
    if (error instanceof TerminalError) throw new TerminalError(message);
  }
  throw new Error(message);
}

export async function inspectAclUser(
  ctx: ExclusiveHandlerContext,
  target: ValkeyTarget,
  name: string,
  passwordRef?: string,
): Promise<AclUser | null> {
  const output = await execAcl(ctx, target, ["GETUSER", name], passwordRef);
  try {
    return AclUserSchema.nullable().parse(JSON.parse(output));
  } catch {
    throw new Error("Valkey ACL GETUSER returned an invalid observation");
  }
}
