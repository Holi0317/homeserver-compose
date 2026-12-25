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
  };
}

export const zitadelRole = defineModel({
  name: "ZitadelRole",
  spec: ZitadelRoleSpecSchema,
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
    handler: async ({ ctx, spec }): Promise<ZitadelRoleApplyResult> =>
      await withZitadelApi(ctx, spec, async (api) => {
        const projectId = await resolveProjectId(api, spec.project);
        const existing = await findRoleByKey(api, projectId, spec.key);
        let changed = false;
        if (existing === null) {
          const body: Json = {
            roleKey: spec.key,
            displayName: spec.displayName ?? spec.key,
          };
          if (spec.group !== undefined) body.group = spec.group;
          await api.call({
            method: "POST",
            path: mgmt(`/projects/${encodeURIComponent(projectId)}/roles`),
            body,
          });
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
            group !== (typeof existing.group === "string" ? existing.group : "")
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
        return { changed, projectId, roleKey: spec.key };
      }),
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
