import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../runtime/model.ts";
import {
  ZitadelTargetSchema,
  findProjectByName,
  friendlyState,
  getProject,
  mgmt,
  withZitadelApi,
  type Json,
} from "./api.ts";
import {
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

export const ZitadelProjectSpecSchema = ZitadelTargetSchema.extend({
  /** Exact project name; the numeric Zitadel ID is observed, not desired. */
  name: z.string().min(1),
  roleAssertion: z.boolean().optional(),
  roleCheck: z.boolean().optional(),
  hasProjectCheck: z.boolean().optional(),
});

export type ZitadelProjectSpec = z.input<typeof ZitadelProjectSpecSchema>;

export interface ZitadelProjectRefreshResult {
  converged: boolean;
  observed: {
    exists: boolean;
    id: string | null;
    name: string;
    state: string | null;
    roleAssertion: boolean | null;
    roleCheck: boolean | null;
    hasProjectCheck: boolean | null;
  };
}

export interface ZitadelProjectApplyResult {
  changed: boolean;
  projectId: string;
}

export interface ZitadelProjectResource {
  key: string;
  spec: ZitadelProjectSpec;
}

export const ZitadelDestroyArgsSchema = z.strictObject({
  allowDestroy: z.boolean().default(false),
});

function observedProject(spec: ZitadelProjectSpec, project: Json | null) {
  return {
    exists: project !== null,
    id: typeof project?.id === "string" ? project.id : null,
    name: typeof project?.name === "string" ? project.name : spec.name,
    state: project === null ? null : friendlyState(project.state),
    // Proto3 omits false booleans; apply uses the same effective defaults.
    roleAssertion:
      project === null ? null : project.projectRoleAssertion === true,
    roleCheck: project === null ? null : project.projectRoleCheck === true,
    hasProjectCheck: project === null ? null : project.hasProjectCheck === true,
  };
}

const projectBinding = z.strictObject({
  orgId: providerId,
  projectId: providerId,
});

export const zitadelProject = defineModel({
  name: "ZitadelProject",
  spec: ZitadelProjectSpecSchema,
  resolveSpec: (ctx, spec) => resolveZitadelScope(ctx, spec),
  snapshotSpec: (spec) => ({ ...spec }),
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.secretRef]),

  refresh: {
    handler: async ({ ctx, spec }): Promise<ZitadelProjectRefreshResult> =>
      await withZitadelApi(ctx, spec, async (api) => {
        const found = await findProjectByName(api, spec.name);
        const project =
          found !== null && typeof found.id === "string"
            ? await getProject(api, found.id)
            : found;
        const observed = observedProject(spec, project);
        const converged =
          project !== null &&
          (spec.roleAssertion === undefined ||
            observed.roleAssertion === spec.roleAssertion) &&
          (spec.roleCheck === undefined ||
            observed.roleCheck === spec.roleCheck) &&
          (spec.hasProjectCheck === undefined ||
            observed.hasProjectCheck === spec.hasProjectCheck);
        return { converged, observed };
      }),
  },

  apply: {
    handler: async ({
      ctx,
      spec,
      management,
      managedBinding,
    }): Promise<ZitadelProjectApplyResult> =>
      await withZitadelApply<ZitadelProjectApplyResult>(
        ctx,
        spec,
        management !== undefined,
        async (api) => {
          let changed = false;
          const found = await findProjectByName(
            api,
            spec.name,
            management !== undefined,
          );
          if (managedBinding !== undefined) {
            const bound = projectBinding.parse(managedBinding);
            requireIncarnation(found?.id === bound.projectId, "project");
          }
          if (management !== undefined && found !== null)
            requireId(found.id, "project");
          const creating = found === null;
          let projectId: string;
          let project: Json;
          if (found === null || typeof found.id !== "string") {
            const created = await api.call({
              method: "POST",
              path: mgmt("/projects"),
              body: { name: spec.name },
            });
            if (typeof created.body.id !== "string" || created.body.id === "") {
              throw new Error(
                "Zitadel project creation returned no project ID",
              );
            }
            projectId = created.body.id;
            project = await getProject(api, projectId);
            changed = true;
          } else {
            projectId = found.id;
            // Search results need not include all fields required by update.
            project = await getProject(api, projectId);
          }
          if (management !== undefined) {
            requireIncarnation(
              project.id === projectId && project.name === spec.name,
              "project",
            );
            requireOrg(project, spec.orgId, "project");
          }

          const current = {
            roleAssertion: project.projectRoleAssertion === true,
            roleCheck: project.projectRoleCheck === true,
            hasProjectCheck: project.hasProjectCheck === true,
          };
          const wanted = {
            roleAssertion: spec.roleAssertion ?? current.roleAssertion,
            roleCheck: spec.roleCheck ?? current.roleCheck,
            hasProjectCheck: spec.hasProjectCheck ?? current.hasProjectCheck,
          };
          if (
            wanted.roleAssertion !== current.roleAssertion ||
            wanted.roleCheck !== current.roleCheck ||
            wanted.hasProjectCheck !== current.hasProjectCheck
          ) {
            await api.call({
              method: "PUT",
              path: mgmt(`/projects/${encodeURIComponent(projectId)}`),
              body: {
                name:
                  typeof project.name === "string" ? project.name : spec.name,
                projectRoleAssertion: wanted.roleAssertion,
                projectRoleCheck: wanted.roleCheck,
                hasProjectCheck: wanted.hasProjectCheck,
                privateLabelingSetting:
                  typeof project.privateLabelingSetting === "string"
                    ? project.privateLabelingSetting
                    : "PRIVATE_LABELING_SETTING_UNSPECIFIED",
              },
            });
            changed = true;
          }
          return {
            changed,
            projectId,
            ...(management !== undefined &&
              creating && {
                creation: { orgId: spec.orgId, projectId },
              }),
          };
        },
      ),
  },

  ownership: {
    target: (spec) => zitadelTarget(spec, spec.name),
    destroySpec: projectBinding,
    check: async ({ ctx, spec, destroySpec }) =>
      await withZitadelApi(ctx, spec, async (api) => {
        const project = await findProjectByName(api, spec.name, true);
        requireIncarnation(project?.id === destroySpec.projectId, "project");
      }),
    bind: ({ spec, applied, refreshed, previous }) =>
      verifiedBinding(
        projectBinding,
        applied,
        previous,
        (proof) =>
          proof.orgId === spec.orgId &&
          proof.projectId === refreshed.observed.id,
      ),
    // The direct provider delete removes dependent apps, roles, and grants.
    destroy: async () => unreviewedZitadelCleanup(),
  },

  destroy: {
    args: ZitadelDestroyArgsSchema,
    handler: async ({ ctx, spec, args }): Promise<{ destroyed: boolean }> => {
      if (!args.allowDestroy) {
        throw new TerminalError(
          `Destroying Zitadel project ${spec.name} requires allowDestroy=true`,
        );
      }
      return await withZitadelApi(ctx, spec, async (api) => {
        const project = await findProjectByName(api, spec.name);
        if (project === null || typeof project.id !== "string") {
          return { destroyed: false };
        }
        await api.call({
          method: "DELETE",
          path: mgmt(`/projects/${encodeURIComponent(project.id)}`),
        });
        return { destroyed: true };
      });
    },
  },
});
