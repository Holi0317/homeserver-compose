import * as restate from "@restatedev/restate-sdk";
import { podmanSecret } from "../../resource/podman/secret.ts";
import { zitadelGrant } from "../../resource/zitadel/grant.ts";
import { zitadelOidcApp } from "../../resource/zitadel/oidc-app.ts";
import { zitadelProject } from "../../resource/zitadel/project.ts";
import { zitadelRole } from "../../resource/zitadel/role.ts";
import { unit } from "../unit.ts";
import { container } from "./container.ts";
import { dataDir } from "./data-dir.ts";
import { adminGrant } from "./grant-admin.ts";
import { metricsEnable } from "./metrics-enable.ts";
import { oidcApp } from "./oidc-app.ts";
import { oidcSecret } from "./oidc-secret.ts";
import { project } from "./project.ts";
import { accessRole } from "./role-access.ts";
import { adminRole } from "./role-admin.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  oidcClientId: string;
  containerChanged: boolean;
}

/**
 * Port of workflows/workflow-app-jellyfin.yaml. The iam job converges the
 * Zitadel project, both roles, the confidential OIDC app, and the owner
 * grant; the runtime job then prepares storage, re-asserts the metrics
 * line in system.xml, and converges the container quadlet bound to the
 * observed OIDC client ID. Quadlet apply carries no forced restart
 * (swamp allowRecreate: false parity) — the user-facing container is
 * left to systemd. Ingress and the metrics network stay owned by
 * AppCaddy and AppVictoriaMetrics.
 */
export const appJellyfin = restate.workflow({
  name: "AppJellyfin",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      _input: RunInput,
    ): Promise<RunSummary> => {
      await ctx.objectClient(zitadelProject, project.key).apply({
        spec: project.spec,
      });
      await ctx.objectClient(zitadelRole, adminRole.key).apply({
        spec: adminRole.spec,
      });
      await ctx.objectClient(zitadelRole, accessRole.key).apply({
        spec: accessRole.spec,
      });
      const oidc = await ctx.objectClient(zitadelOidcApp, oidcApp.key).apply({
        spec: oidcApp.spec,
      });
      await ctx.objectClient(zitadelGrant, adminGrant.key).apply({
        spec: adminGrant.spec,
      });

      await unit(ctx, dataDir).apply({});
      await unit(ctx, metricsEnable).apply({});
      await ctx.objectClient(podmanSecret, oidcSecret.key).apply({
        spec: oidcSecret.spec,
      });
      const appliedContainer = await unit(ctx, container(oidc.clientId)).apply(
        {},
      );

      return {
        oidcClientId: oidc.clientId,
        containerChanged: appliedContainer.changed,
      };
    },
  },
});
