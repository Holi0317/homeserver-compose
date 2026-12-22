import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../lib/model.ts";
import { withOpSecret } from "../../lib/secrets.ts";
import {
  aclSetUserDirectives,
  type AclUser,
  execAcl,
  parseAclList,
  sha256Hex,
  ValkeyTargetSpecSchema,
} from "./_lib.ts";

/**
 * Valkey ACL user resource kind: converge one ACL user of the shared Valkey
 * instance (port of the swamp-era @holi0317/valkey/user model).
 *
 * The desired password and the admin credential are 1Password references.
 * Both are resolved inside activities; only their SHA-256 hashes cross the
 * journal, matching what `ACL LIST` itself reports. Drift is converged with
 * `ACL SETUSER` and persisted with `ACL SAVE`.
 */

const UserNameSchema = z
  .string()
  .min(1)
  .max(63)
  .regex(
    /^[A-Za-z0-9_.-]+$/,
    "Usernames must contain only letters, digits, underscores, dots, and dashes",
  );

const RuleSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^\S+$/, "ACL rules must not contain whitespace");

export const ValkeyUserSpecSchema = z.strictObject({
  ...ValkeyTargetSpecSchema.shape,
  userName: UserNameSchema,
  enabled: z
    .boolean()
    .default(true)
    .describe("Whether the user may authenticate"),
  keyPatterns: z
    .array(RuleSchema)
    .default(["~*"])
    .describe("Key access patterns (`~` globs or `%R~`/`%W~` permissions)"),
  channelPatterns: z
    .array(RuleSchema)
    .default(["&*"])
    .describe("Pub/sub channel patterns"),
  commands: z
    .array(RuleSchema)
    .default(["+@all"])
    .describe(
      "Command rules (categories such as `+@all` or individual commands)",
    ),
  database: z
    .number()
    .int()
    .min(0)
    .max(15)
    .optional()
    .describe(
      "Logical database (0-15) this consumer uses. A declared allocation recorded in state for application wiring; the server cannot pin a user to a database.",
    ),
  /** 1Password reference; its resolved value is never journaled. */
  passwordOpReference: z.string().min(1).optional(),
  /** 1Password reference for the management credential. */
  adminPasswordOpReference: z.string().min(1),
});

export type ValkeyUserSpec = z.input<typeof ValkeyUserSpecSchema>;
type ResolvedValkeyUserSpec = z.output<typeof ValkeyUserSpecSchema>;

interface DesiredUser {
  on: boolean;
  passwordHash: string | null;
  keys: string[];
  channels: string[];
  commands: string[];
}

export interface ValkeyUserObserved {
  exists: boolean;
  userName: string;
  enabled?: boolean;
  keyPatterns?: string[];
  channelPatterns?: string[];
  commands?: string[];
  passwordMatches?: boolean;
  database?: number;
}

export interface ValkeyUserRefreshResult {
  converged: boolean;
  observed: ValkeyUserObserved;
}

export interface ValkeyUserApplyResult {
  userName: string;
  changed: boolean;
}

export interface ValkeyUserResource {
  key: string;
  spec: ValkeyUserSpec;
}

const DestroyArgsSchema = z.strictObject({
  allowDestroy: z.boolean().default(false),
});

async function desiredUser(
  ctx: Parameters<typeof execAcl>[0],
  spec: ResolvedValkeyUserSpec,
): Promise<DesiredUser> {
  return {
    on: spec.enabled,
    passwordHash:
      spec.passwordOpReference === undefined
        ? null
        : await withOpSecret(ctx, spec.passwordOpReference, async (password) =>
            sha256Hex(password),
          ),
    keys: spec.keyPatterns,
    channels: spec.channelPatterns,
    commands: spec.commands,
  };
}

async function inspectUser(
  ctx: Parameters<typeof execAcl>[0],
  spec: ResolvedValkeyUserSpec,
): Promise<AclUser | null> {
  const result = await execAcl(ctx, spec, ["ACL", "LIST"]);
  return parseAclList(result.stdout, spec.userName);
}

function observedFrom(
  spec: ResolvedValkeyUserSpec,
  user: AclUser | null,
  desired: DesiredUser,
): ValkeyUserObserved {
  return {
    exists: user !== null,
    userName: spec.userName,
    ...(user === null
      ? {}
      : {
          enabled: user.on,
          keyPatterns: user.keys,
          channelPatterns: user.channels,
          commands: user.commands,
          ...(desired.passwordHash === null
            ? {}
            : {
                passwordMatches: user.passwordHashes.includes(
                  desired.passwordHash,
                ),
              }),
        }),
    ...(spec.database === undefined ? {} : { database: spec.database }),
  };
}

export const valkeyUser = defineModel({
  name: "ValkeyUser",
  spec: ValkeyUserSpecSchema,
  snapshotSpec: (spec) => ({ ...spec }),
  snapshotError: (error, spec) =>
    modelErrorMessage(error, [
      spec.passwordOpReference,
      spec.adminPasswordOpReference,
    ]),

  refresh: {
    handler: async ({ ctx, spec }): Promise<ValkeyUserRefreshResult> => {
      const desired = await desiredUser(ctx, spec);
      const user = await inspectUser(ctx, spec);
      return {
        converged: aclSetUserDirectives(desired, user).length === 0,
        observed: observedFrom(spec, user, desired),
      };
    },
  },

  apply: {
    handler: async ({ ctx, spec }): Promise<ValkeyUserApplyResult> => {
      const desired = await desiredUser(ctx, spec);
      const before = await inspectUser(ctx, spec);
      const directives = aclSetUserDirectives(desired, before);
      if (directives.length > 0) {
        await execAcl(ctx, spec, [
          "ACL",
          "SETUSER",
          spec.userName,
          ...directives,
        ]);
        await execAcl(ctx, spec, ["ACL", "SAVE"]);
      }
      const after = await inspectUser(ctx, spec);
      if (after === null) {
        throw new Error(
          `Valkey ACL user ${spec.userName} was not found after apply`,
        );
      }
      const remaining = aclSetUserDirectives(desired, after);
      if (remaining.length > 0) {
        throw new Error(
          `Valkey ACL user ${spec.userName} did not converge; remaining drift: ${remaining.join(
            " ",
          )}`,
        );
      }
      return { userName: spec.userName, changed: directives.length > 0 };
    },
  },

  destroy: {
    args: DestroyArgsSchema,
    handler: async ({ ctx, spec, args }): Promise<{ destroyed: boolean }> => {
      if (spec.userName === "default") {
        throw new TerminalError("The default Valkey user cannot be destroyed");
      }
      if (!args.allowDestroy) {
        throw new TerminalError(
          `Destroying Valkey ACL user ${spec.userName} requires allowDestroy=true`,
        );
      }
      await execAcl(ctx, spec, ["ACL", "DELUSER", spec.userName]);
      await execAcl(ctx, spec, ["ACL", "SAVE"]);
      return { destroyed: true };
    },
  },
});
