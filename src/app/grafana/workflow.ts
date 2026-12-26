import { caddyIngress, INGRESS_KEY } from "../../resource/caddy/config.ts";
import { caddySite } from "../../resource/caddy/site.ts";
import { postgresDatabase } from "../../resource/postgres/database.ts";
import { postgresRole } from "../../resource/postgres/role.ts";
import { podmanSecret } from "../../resource/podman/secret.ts";
import { zitadelGrant } from "../../resource/zitadel/grant.ts";
import { zitadelOidcApp } from "../../resource/zitadel/oidc-app.ts";
import { zitadelProject } from "../../resource/zitadel/project.ts";
import { zitadelRole } from "../../resource/zitadel/role.ts";
import { defineWorkflow, type WorkflowScope } from "../../runtime/workflow.ts";
import { applyManagedFile as managedFile } from "../file.ts";
import { applyUnit as unit } from "../unit.ts";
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
import { site } from "./site.ts";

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
 * and the container restart applies config and network changes before exposing
 * Grafana through Caddy.
 */
export const appGrafana = defineWorkflow({
  name: "AppGrafana",
  run: async (scope: WorkflowScope, _input: RunInput): Promise<RunSummary> => {
    await scope.call(caddyIngress, INGRESS_KEY, "requireReady");
    await scope.apply(postgresRole, role.key, { spec: role.spec });
    await scope.apply(postgresDatabase, database.key, {
      spec: database.spec,
    });

    await scope.apply(zitadelProject, project.key, {
      spec: project.spec,
    });
    await scope.apply(zitadelRole, adminRole.key, {
      spec: adminRole.spec,
    });
    await scope.apply(zitadelRole, viewerRole.key, {
      spec: viewerRole.spec,
    });
    const oidc = await scope.apply(zitadelOidcApp, oidcApp.key, {
      spec: oidcApp.spec,
    });
    await scope.apply(zitadelGrant, adminGrant.key, {
      spec: adminGrant.spec,
    });

    await unit(scope, dataDir);
    await managedFile(scope, datasources);
    await managedFile(scope, dashboardProvider);
    await managedFile(scope, dashboardHost);
    await managedFile(scope, alertRules);
    await managedFile(scope, alertPolicy);
    await managedFile(scope, alertContactPoints);
    const appliedConfig = await managedFile(scope, config(oidc.clientId));
    await scope.apply(podmanSecret, adminPasswordSecret.key, {
      spec: adminPasswordSecret.spec,
    });
    await scope.apply(podmanSecret, dbPasswordSecret.key, {
      spec: dbPasswordSecret.spec,
    });

    const appliedContainer = await unit(scope, container);
    const restarted = await unit(scope, container, {
      action: "restart",
      force: true,
    });
    await scope.apply(caddySite, site.key, { spec: site.spec });

    return {
      oidcClientId: oidc.clientId,
      configDigest: appliedConfig.digest,
      containerChanged: appliedContainer.changed,
      containerRestarted: restarted.action === "restart",
    };
  },
});
