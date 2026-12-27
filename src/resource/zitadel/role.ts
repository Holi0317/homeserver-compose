import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../runtime/model.ts";
import {
  ZitadelTargetSchema,
  findProjectByName,
  findRoleByKey,
  looksLikeId,
  mgmt,
  resolveProjectId,
  withZitadelApi,
  type Json,
} from "./api.ts";
import { ZitadelDestroyArgsSchema } from "./project.ts";
import {
  creationDate,
  managedProjectId,
  providerId,
  requireIncarnation,
  requireOrg,
  resolveZitadelScope,
  unreviewedZitadelCleanup,
  verifiedBinding,
  withZitadelApply,
  zitadelTarget,
} from "./managed.ts";

export const ZitadelRoleSpecSchema = ZitadelTargetSchema.extend({
  /** Exact project name or numeric project ID. */
  project: z.string().min(1),
  /** Role identity within the project. */
  key: z.string().min(1),
  displayName: z.string().optional(),
  group: z.string().optional(),
});

export type ZitadelRoleSpec = z.input<typeof ZitadelRoleSpecSchema>;

export interface ZitadelRoleRefreshResult {
  converged: boolean;
  observed: {
    exists: boolean;
    project: string;
    projectId: string | null;
    key: string;
    displayName: string | null;
    group: string | null;
    creationDate?: string;
  };
}

export interface ZitadelRoleApplyResult {
  changed: boolean;
  projectId: string;
  roleKey: string;
}

export interface ZitadelRoleResource {
  key: string;
  spec: ZitadelRoleSpec;
}

function observedRole(
  spec: ZitadelRoleSpec,
  projectId: string | null,
  role: Json | null,
) {
  return {
    exists: role !== null,
    project: spec.project,
    projectId,
    key: spec.key,
    displayName:
      typeof role?.displayName === "string" ? role.displayName : null,
    group: typeof role?.group === "string" ? role.group : null,
    creationDate: role === null ? undefined : creationDate(role),
  };
}

const roleBinding = z.strictObject({
  orgId: providerId,
  projectId: providerId,
  roleKey: z.string().min(1),
  creationDate: z.iso.datetime(),
});

export const zitadelRole = defineModel({
  name: "ZitadelRole",
  spec: ZitadelRoleSpecSchema,
  resolveSpec: (ctx, spec) => resolveZitadelScope(ctx, spec),
  snapshotSpec: (spec) => ({ ...spec }),
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.secretRef]),

  refresh: {
    handler: async ({ ctx, spec }): Promise<ZitadelRoleRefreshResult> =>
      await withZitadelApi(ctx, spec, async (api) => {
        const project = looksLikeId(spec.project)
          ? null
          : await findProjectByName(api, spec.project);
        const projectId = looksLikeId(spec.project)
          ? spec.project
          : typeof project?.id === "string"
            ? project.id
            : null;
        const role =
          projectId === null
            ? null
            : await findRoleByKey(api, projectId, spec.key);
        const observed = observedRole(spec, projectId, role);
        const converged =
          role !== null &&
          (spec.displayName === undefined ||
            observed.displayName === spec.displayName) &&
          (spec.group === undefined || (observed.group ?? "") === spec.group);
        return { converged, observed };
      }),
  },

  apply: {
    handler: async ({
      ctx,
      spec,
      management,
      managedBinding,
    }): Promise<ZitadelRoleApplyResult> =>
      await withZitadelApply<ZitadelRoleApplyResult>(
        ctx,
        spec,
        management !== undefined,
        async (api) => {
          const projectId =
            management === undefined
              ? await resolveProjectId(api, spec.project)
              : await managedProjectId(api, spec.project, spec.orgId);
          const existing = await findRoleByKey(
            api,
            projectId,
            spec.key,
            management !== undefined,
          );
          if (management !== undefined && existing !== null)
            requireOrg(existing, spec.orgId, "role");
          if (managedBinding !== undefined) {
            const bound = roleBinding.parse(managedBinding);
            requireIncarnation(
              bound.projectId === projectId &&
                existing !== null &&
                creationDate(existing) === bound.creationDate,
              "role",
            );
          }
          let changed = false;
          let createdAt: string | undefined;
          if (existing === null) {
            const body: Json = {
              roleKey: spec.key,
              displayName: spec.displayName ?? spec.key,
            };
            if (spec.group !== undefined) body.group = spec.group;
            const created = await api.call({
              method: "POST",
              path: mgmt(`/projects/${encodeURIComponent(projectId)}/roles`),
              body,
            });
            if (management !== undefined) {
              requireOrg(created.body, spec.orgId, "role creation");
              createdAt = creationDate(created.body);
            }
            changed = true;
          } else {
            const displayName =
              spec.displayName ??
              (typeof existing.displayName === "string"
                ? existing.displayName
                : spec.key);
            const group =
              spec.group ??
              (typeof existing.group === "string" ? existing.group : "");
            if (
              displayName !==
                (typeof existing.displayName === "string"
                  ? existing.displayName
                  : spec.key) ||
              group !==
                (typeof existing.group === "string" ? existing.group : "")
            ) {
              await api.call({
                method: "PUT",
                path: mgmt(
                  `/projects/${encodeURIComponent(projectId)}/roles/${encodeURIComponent(spec.key)}`,
                ),
                body: { displayName, group },
              });
              changed = true;
            }
          }
          return {
            changed,
            projectId,
            roleKey: spec.key,
            ...(createdAt !== undefined && {
              creation: {
                orgId: spec.orgId,
                projectId,
                roleKey: spec.key,
                creationDate: createdAt,
              },
            }),
          };
        },
      ),
  },

  ownership: {
    target: (spec) => zitadelTarget(spec, spec.project, spec.key),
    destroySpec: roleBinding,
    check: async ({ ctx, spec, destroySpec }) =>
      await withZitadelApi(ctx, spec, async (api) => {
        const role = await findRoleByKey(
          api,
          destroySpec.projectId,
          destroySpec.roleKey,
          true,
        );
        requireIncarnation(
          role !== null && creationDate(role) === destroySpec.creationDate,
          "role",
        );
      }),
    bind: ({ spec, applied, refreshed, previous }) =>
      verifiedBinding(
        roleBinding,
        applied,
        previous,
        (proof) =>
          proof.orgId === spec.orgId &&
          proof.projectId === refreshed.observed.projectId &&
          proof.roleKey === refreshed.observed.key &&
          proof.creationDate === refreshed.observed.creationDate,
      ),
    // Roles have no immutable ID that their cascade-capable delete accepts.
    destroy: async () => unreviewedZitadelCleanup(),
  },

  destroy: {
    args: ZitadelDestroyArgsSchema,
    handler: async ({ ctx, spec, args }): Promise<{ destroyed: boolean }> => {
      if (!args.allowDestroy) {
        throw new TerminalError(
          `Destroying Zitadel role ${spec.key} in project ${spec.project} requires allowDestroy=true`,
        );
      }
      return await withZitadelApi(ctx, spec, async (api) => {
        const project = looksLikeId(spec.project)
          ? null
          : await findProjectByName(api, spec.project);
        const projectId = looksLikeId(spec.project)
          ? spec.project
          : typeof project?.id === "string"
            ? project.id
            : null;
        const role =
          projectId === null
            ? null
            : await findRoleByKey(api, projectId, spec.key);
        if (projectId === null || role === null) return { destroyed: false };
        await api.call({
          method: "DELETE",
          path: mgmt(
            `/projects/${encodeURIComponent(projectId)}/roles/${encodeURIComponent(spec.key)}`,
          ),
        });
        return { destroyed: true };
      });
    },
  },
});
