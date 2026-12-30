import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../runtime/model.ts";
import { SecretRefSchema } from "../../secrets/store.ts";
import {
  aclSetUserDirectives,
  type AclUser,
  execAcl,
  inspectAclUser,
  type ResolvedValkeyTarget,
  resolveValkeyTarget,
  ValkeyTargetSpecSchema,
  valkeyUserIdentity,
} from "./_lib.ts";

/**
 * Valkey ACL user resource kind: converge one ACL user of the shared Valkey
 * instance (port of the swamp-era @holi0317/valkey/user model).
 *
 * Password comparison happens at the target; only match information crosses
 * the journal. Drift is converged with ACL SETUSER and persisted with ACL SAVE.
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
  .regex(/^\S+$/, "ACL rules must not contain whitespace")
  .refine((rule) => !rule.includes("\0"), "ACL rules must not contain NUL");

export const ValkeyUserSpecSchema = z.strictObject({
  ...ValkeyTargetSpecSchema.shape,
  userName: UserNameSchema,
  enabled: z
    .boolean()
    .default(true)
    .describe("Whether the user may authenticate"),
  keyPatterns: z
    .array(RuleSchema.regex(/^(?:~|%(?:R|W|RW|WR)~)/))
    .default(["~*"])
    .describe("Key access patterns (`~` globs or `%R~`/`%W~` permissions)"),
  channelPatterns: z
    .array(RuleSchema.regex(/^&/))
    .default(["&*"])
    .describe("Pub/sub channel patterns"),
  commands: z
    .array(RuleSchema.regex(/^[+-]/))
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
  /** Logical reference for this user's password. */
  secretRef: SecretRefSchema.optional(),
  /** Logical reference for the management credential. */
  adminSecretRef: SecretRefSchema,
});

export type ValkeyUserSpec = z.input<typeof ValkeyUserSpecSchema>;
type ResolvedValkeyUserSpec = z.output<typeof ValkeyUserSpecSchema> &
  ResolvedValkeyTarget;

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

const ACL_SAVE_PENDING = "valkey/acl-save-pending";

function observedFrom(
  spec: ResolvedValkeyUserSpec,
  user: AclUser | null,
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
          ...(spec.secretRef !== undefined
            ? { passwordMatches: user.passwordMatches }
            : {}),
        }),
    ...(spec.database === undefined ? {} : { database: spec.database }),
  };
}

export const valkeyUser = defineModel({
  name: "ValkeyUser",
  spec: ValkeyUserSpecSchema,
  resolveSpec: async (ctx, spec): Promise<ResolvedValkeyUserSpec> => ({
    ...spec,
    ...(await resolveValkeyTarget(ctx, spec.ssh)),
  }),
  snapshotSpec: (spec) => ({
    ssh: spec.ssh,
    containerName: spec.containerName,
    userName: spec.userName,
    enabled: spec.enabled,
    keyPatterns: spec.keyPatterns,
    channelPatterns: spec.channelPatterns,
    commands: spec.commands,
    database: spec.database,
    timeoutSeconds: spec.timeoutSeconds,
  }),
  snapshotError: (error, spec) =>
    modelErrorMessage(error, [spec.secretRef, spec.adminSecretRef]),

  refresh: {
    handler: async ({ ctx, spec }): Promise<ValkeyUserRefreshResult> => {
      const user = await inspectAclUser(
        ctx,
        spec,
        spec.userName,
        spec.secretRef,
      );
      return {
        converged: aclSetUserDirectives(spec, user).rules.length === 0,
        observed: observedFrom(spec, user),
      };
    },
  },

  apply: {
    handler: async ({ ctx, spec }): Promise<ValkeyUserApplyResult> => {
      const before = await inspectAclUser(
        ctx,
        spec,
        spec.userName,
        spec.secretRef,
      );
      const { rules, updatePassword } = aclSetUserDirectives(spec, before);
      const aclChanged = rules.length > 0;
      const needsSave =
        aclChanged || (await ctx.get<boolean>(ACL_SAVE_PENDING)) === true;
      if (aclChanged) {
        // A failed save can leave the live ACL converged but not persisted.
        ctx.set(ACL_SAVE_PENDING, true);
        await execAcl(
          ctx,
          spec,
          ["SETUSER", spec.userName, ...rules],
          updatePassword ? spec.secretRef : undefined,
        );
      }
      if (needsSave) {
        await execAcl(ctx, spec, ["SAVE"]);
        ctx.clear(ACL_SAVE_PENDING);
      }
      const after = await inspectAclUser(
        ctx,
        spec,
        spec.userName,
        spec.secretRef,
      );
      if (
        after === null ||
        aclSetUserDirectives(spec, after).rules.length > 0
      ) {
        throw new Error(
          `Valkey ACL user ${spec.userName} did not converge after apply`,
        );
      }
      return { userName: spec.userName, changed: needsSave };
    },
  },

  destroy: {
    args: DestroyArgsSchema,
    handler: async ({ ctx, spec }): Promise<{ destroyed: boolean }> => {
      ctx.set(ACL_SAVE_PENDING, true);
      await execAcl(ctx, spec, ["DELUSER", spec.userName]);
      await execAcl(ctx, spec, ["SAVE"]);
      ctx.clear(ACL_SAVE_PENDING);
      return { destroyed: true };
    },
  },
  validateDestroy: ({ spec, args }) => {
    if (spec.userName === "default") {
      throw new TerminalError("The default Valkey user cannot be destroyed");
    }
    if (!args.allowDestroy) {
      throw new TerminalError(
        `Destroying Valkey ACL user ${spec.userName} requires allowDestroy=true`,
      );
    }
  },

  ownership: {
    target: (spec) => valkeyUserIdentity(spec),
    destroySpec: z.never(),
    protect: (spec) => spec.userName === "default",
    // ACLs have no durable incarnation ID. Even a user we just created can
    // be replaced under the same name. Managed cleanup is not authorized to
    // delete or forget this claim, nor can it infer allowDestroy consent.
    bind: () => ({ kind: "unknown" }),
  },
});
