import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../runtime/model.ts";
import {
  ZitadelTargetSchema,
  findGrant,
  findProjectByName,
  friendlyState,
  looksLikeId,
  mgmt,
  resolveProjectId,
  resolveUserId,
  withZitadelApi,
  type Json,
} from "./api.ts";
import { ZitadelDestroyArgsSchema } from "./project.ts";
import {
  managedProjectId,
  managedUserId,
  providerId,
  requireId,
  requireIncarnation,
  requireOrg,
  resolveZitadelScope,
  unreviewedZitadelCleanup,
  verifiedBinding,
  withZitadelApply,
  zitadelTarget,
} from "./managed.ts";

export const ZitadelGrantSpecSchema = ZitadelTargetSchema.extend({
  /** Numeric user ID or exact login name. */
  user: z.string().min(1),
  /** Exact project name or numeric project ID. */
  project: z.string().min(1),
  /** Exact desired role set; omitted roles are revoked. */
  roleKeys: z.array(z.string()).default([]),
});

export type ZitadelGrantSpec = z.input<typeof ZitadelGrantSpecSchema>;

export interface ZitadelGrantRefreshResult {
  converged: boolean;
  observed: {
    exists: boolean;
    grantId: string | null;
    user: string;
    userId: string | null;
    project: string;
    projectId: string | null;
    roleKeys: string[] | null;
    state: string | null;
  };
}

export interface ZitadelGrantApplyResult {
  changed: boolean;
  grantId: string;
  userId: string;
  projectId: string;
}

export interface ZitadelGrantResource {
  key: string;
  spec: ZitadelGrantSpec;
}

/** Role lists are sets, so API ordering is not drift. */
export function sameRoleKeys(a: string[], b: string[]): boolean {
  const left = [...a].sort();
  const right = [...b].sort();
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

const grantBinding = z.strictObject({
  orgId: providerId,
  projectId: providerId,
  userId: providerId,
  grantId: providerId,
});

function verifyDirectGrant(grant: Json, orgId: string): string {
  requireOrg(grant, orgId, "grant");
  if (
    grant.orgId !== orgId ||
    (grant.projectGrantId !== undefined && grant.projectGrantId !== "")
  ) {
    throw new TerminalError(
      "Zitadel grant is not a direct grant in the selected organization",
    );
  }
  return requireId(grant.id, "grant");
}

export const zitadelGrant = defineModel({
  name: "ZitadelGrant",
  spec: ZitadelGrantSpecSchema,
  resolveSpec: (ctx, spec) => resolveZitadelScope(ctx, spec),
  snapshotSpec: (spec) => ({ ...spec }),
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.secretRef]),

  refresh: {
    handler: async ({ ctx, spec }): Promise<ZitadelGrantRefreshResult> =>
      await withZitadelApi(ctx, spec, async (api) => {
        // Refresh observes absent references rather than requiring their apply.
        const userId = await resolveUserId(api, spec.user).catch(() => null);
        const project =
          looksLikeId(spec.project) || userId === null
            ? null
            : await findProjectByName(api, spec.project);
        const projectId = looksLikeId(spec.project)
          ? spec.project
          : typeof project?.id === "string"
            ? project.id
            : null;
        const grant =
          userId !== null && projectId !== null
            ? await findGrant(api, userId, projectId)
            : null;
        const roleKeys =
          grant === null
            ? null
            : Array.isArray(grant.roleKeys)
              ? grant.roleKeys.map(String)
              : [];
        const observed = {
          exists: grant !== null,
          grantId: typeof grant?.id === "string" ? grant.id : null,
          user: spec.user,
          userId,
          project: spec.project,
          projectId,
          roleKeys,
          state: grant === null ? null : friendlyState(grant.state),
        };
        return {
          converged: roleKeys !== null && sameRoleKeys(roleKeys, spec.roleKeys),
          observed,
        };
      }),
  },

  apply: {
    handler: async ({
      ctx,
      spec,
      management,
      managedBinding,
    }): Promise<ZitadelGrantApplyResult> =>
      await withZitadelApply<ZitadelGrantApplyResult>(
        ctx,
        spec,
        management !== undefined,
        async (api) => {
          const userId =
            management === undefined
              ? await resolveUserId(api, spec.user)
              : await managedUserId(api, spec.user);
          const projectId =
            management === undefined
              ? await resolveProjectId(api, spec.project)
              : await managedProjectId(api, spec.project, spec.orgId);
          const existing = await findGrant(
            api,
            userId,
            projectId,
            management !== undefined,
          );
          let expectedId =
            management !== undefined && existing !== null
              ? verifyDirectGrant(existing, spec.orgId)
              : undefined;
          if (managedBinding !== undefined) {
            const bound = grantBinding.parse(managedBinding);
            requireIncarnation(
              bound.userId === userId &&
                bound.projectId === projectId &&
                bound.grantId === expectedId,
              "grant",
            );
          }
          let changed = false;
          const creating = existing === null;
          if (existing === null || typeof existing.id !== "string") {
            const created = await api.call({
              method: "POST",
              path: mgmt(`/users/${encodeURIComponent(userId)}/grants`),
              body: { projectId, roleKeys: spec.roleKeys },
            });
            if (management !== undefined)
              expectedId = requireId(
                created.body.userGrantId,
                "grant creation",
              );
            changed = true;
          } else {
            const current = Array.isArray(existing.roleKeys)
              ? existing.roleKeys.map(String)
              : [];
            if (!sameRoleKeys(current, spec.roleKeys)) {
              await api.call({
                method: "PUT",
                path: mgmt(
                  `/users/${encodeURIComponent(userId)}/grants/${encodeURIComponent(existing.id)}`,
                ),
                body: { roleKeys: spec.roleKeys },
              });
              changed = true;
            }
          }
          const grant = await findGrant(
            api,
            userId,
            projectId,
            management !== undefined,
          );
          if (grant === null || typeof grant.id !== "string") {
            throw new Error(
              "Zitadel grant has no observable grant ID after apply",
            );
          }
          if (management !== undefined) {
            const grantId = verifyDirectGrant(grant, spec.orgId);
            requireIncarnation(grantId === expectedId, "grant");
          }
          return {
            changed,
            grantId: grant.id,
            userId,
            projectId,
            ...(management !== undefined &&
              creating && {
                creation: {
                  orgId: spec.orgId,
                  grantId: grant.id,
                  userId,
                  projectId,
                },
              }),
          };
        },
      ),
  },

  ownership: {
    target: (spec) => zitadelTarget(spec, spec.project, spec.user),
    destroySpec: grantBinding,
    check: async ({ ctx, spec, destroySpec }) =>
      await withZitadelApi(ctx, spec, async (api) => {
        const grant = await findGrant(
          api,
          destroySpec.userId,
          destroySpec.projectId,
          true,
        );
        requireIncarnation(
          grant !== null &&
            verifyDirectGrant(grant, spec.orgId) === destroySpec.grantId,
          "grant",
        );
      }),
    bind: ({ spec, applied, refreshed, previous }) =>
      verifiedBinding(
        grantBinding,
        applied,
        previous,
        (proof) =>
          proof.orgId === spec.orgId &&
          proof.grantId === refreshed.observed.grantId &&
          proof.projectId === refreshed.observed.projectId &&
          proof.userId === refreshed.observed.userId,
      ),
    destroy: async () => unreviewedZitadelCleanup(),
  },

  destroy: {
    args: ZitadelDestroyArgsSchema,
    handler: async ({ ctx, spec, args }): Promise<{ destroyed: boolean }> => {
      if (!args.allowDestroy) {
        throw new TerminalError(
          `Destroying the grant of ${spec.user} on project ${spec.project} requires allowDestroy=true`,
        );
      }
      return await withZitadelApi(ctx, spec, async (api) => {
        const userId = await resolveUserId(api, spec.user).catch(() => null);
        const project =
          looksLikeId(spec.project) || userId === null
            ? null
            : await findProjectByName(api, spec.project);
        const projectId = looksLikeId(spec.project)
          ? spec.project
          : typeof project?.id === "string"
            ? project.id
            : null;
        if (userId === null || projectId === null) return { destroyed: false };
        const grant = await findGrant(api, userId, projectId);
        if (grant === null || typeof grant.id !== "string") {
          return { destroyed: false };
        }
        await api.call({
          method: "DELETE",
          path: mgmt(
            `/users/${encodeURIComponent(userId)}/grants/${encodeURIComponent(grant.id)}`,
          ),
        });
        return { destroyed: true };
      });
    },
  },
});
