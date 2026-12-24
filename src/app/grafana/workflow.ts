import * as restate from "@restatedev/restate-sdk";
import { postgresDatabase } from "../../resource/postgres/database.ts";
import { postgresRole } from "../../resource/postgres/role.ts";
import { podmanSecret } from "../../resource/podman/secret.ts";
import { zitadelGrant } from "../../resource/zitadel/grant.ts";
import { zitadelOidcApp } from "../../resource/zitadel/oidc-app.ts";
import { zitadelProject } from "../../resource/zitadel/project.ts";
import { zitadelRole } from "../../resource/zitadel/role.ts";
import { managedFile } from "../file.ts";
import { unit } from "../unit.ts";
import { alertContactPoints } from "./alert-contact-points.ts";
import { alertPolicy } from "./alert-policy.ts";
import { alertRules } from "./alert-rules.ts";
import { config } from "./config.ts";
import { container } from "./container.ts";
import { dashboardHost } from "./dashboard-host.ts";
import { dashboardProvider } from "./dashboard-provider.ts";
import { dataDir } from "./data-dir.ts";
import { database } from "./database.ts";
import { datasources } from "./datasources.ts";
import { adminGrant } from "./grant-admin.ts";
import { oidcApp } from "./oidc-app.ts";
import { project } from "./project.ts";
import { adminRole } from "./role-admin.ts";
import { viewerRole } from "./role-viewer.ts";
import { role } from "./role.ts";
import { adminPasswordSecret, dbPasswordSecret } from "./secrets.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  oidcClientId: string;
  configDigest: string;
  containerChanged: boolean;
  containerRestarted: boolean;
}

/**
 * Port of workflows/workflow-app-grafana.yaml. PostgreSQL and Zitadel are
 * converged before runtime provisioning; the OIDC client ID feeds grafana.ini,
 * and the container restart applies config and network changes. Ingress and
 * Tailscale Serve remain owned by AppCaddy.
 */
export const appGrafana = restate.workflow({
  name: "AppGrafana",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      _input: RunInput,
    ): Promise<RunSummary> => {
      await ctx.objectClient(postgresRole, role.key).apply({ spec: role.spec });
      await ctx.objectClient(postgresDatabase, database.key).apply({
        spec: database.spec,
      });

      await ctx.objectClient(zitadelProject, project.key).apply({
        spec: project.spec,
      });
      await ctx.objectClient(zitadelRole, adminRole.key).apply({
        spec: adminRole.spec,
      });
      await ctx.objectClient(zitadelRole, viewerRole.key).apply({
        spec: viewerRole.spec,
      });
      const oidc = await ctx.objectClient(zitadelOidcApp, oidcApp.key).apply({
        spec: oidcApp.spec,
      });
      await ctx.objectClient(zitadelGrant, adminGrant.key).apply({
        spec: adminGrant.spec,
      });

      await unit(ctx, dataDir).apply({});
      await managedFile(ctx, datasources).apply();
      await managedFile(ctx, dashboardProvider).apply();
      await managedFile(ctx, dashboardHost).apply();
      await managedFile(ctx, alertRules).apply();
      await managedFile(ctx, alertPolicy).apply();
      await managedFile(ctx, alertContactPoints).apply();
      const appliedConfig = await managedFile(
        ctx,
        config(oidc.clientId),
      ).apply();
      await ctx.objectClient(podmanSecret, adminPasswordSecret.key).apply({
        spec: adminPasswordSecret.spec,
      });
      await ctx.objectClient(podmanSecret, dbPasswordSecret.key).apply({
        spec: dbPasswordSecret.spec,
      });

      const appliedContainer = await unit(ctx, container).apply({});
      const restarted = await unit(ctx, container).apply({
        action: "restart",
        force: true,
      });

      return {
        oidcClientId: oidc.clientId,
        configDigest: appliedConfig.digest,
        containerChanged: appliedContainer.changed,
        containerRestarted: restarted.action === "restart",
      };
    },
  },
});
