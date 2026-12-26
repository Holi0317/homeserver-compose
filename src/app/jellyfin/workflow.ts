import { caddyIngress, INGRESS_KEY } from "../../resource/caddy/config.ts";
import { caddySite } from "../../resource/caddy/site.ts";
import { podmanSecret } from "../../resource/podman/secret.ts";
import { zitadelGrant } from "../../resource/zitadel/grant.ts";
import { zitadelOidcApp } from "../../resource/zitadel/oidc-app.ts";
import { zitadelProject } from "../../resource/zitadel/project.ts";
import { zitadelRole } from "../../resource/zitadel/role.ts";
import { defineWorkflow, type WorkflowScope } from "../../runtime/workflow.ts";
import { applyUnit as unit } from "../unit.ts";
import { container } from "./container.ts";
import { dataDir } from "./data-dir.ts";
import { adminGrant } from "./grant-admin.ts";
import { metricsEnable } from "./metrics-enable.ts";
import { oidcApp } from "./oidc-app.ts";
import { oidcSecret } from "./oidc-secret.ts";
import { project } from "./project.ts";
import { accessRole } from "./role-access.ts";
import { adminRole } from "./role-admin.ts";
import { site } from "./site.ts";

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
 * (swamp allowRecreate: false parity). Publish Jellyfin's own ingress site
 * after applying the container; AppVictoriaMetrics owns the metrics network.
 */
export const appJellyfin = defineWorkflow({
  name: "AppJellyfin",
  run: async (scope: WorkflowScope, _input: RunInput): Promise<RunSummary> => {
    await scope.call(caddyIngress, INGRESS_KEY, "requireReady");
    await scope.apply(zitadelProject, project.key, {
      spec: project.spec,
    });
    await scope.apply(zitadelRole, adminRole.key, {
      spec: adminRole.spec,
    });
    await scope.apply(zitadelRole, accessRole.key, {
      spec: accessRole.spec,
    });
    const oidc = await scope.apply(zitadelOidcApp, oidcApp.key, {
      spec: oidcApp.spec,
    });
    await scope.apply(zitadelGrant, adminGrant.key, {
      spec: adminGrant.spec,
    });

    await unit(scope, dataDir);
    await unit(scope, metricsEnable);
    await scope.apply(podmanSecret, oidcSecret.key, {
      spec: oidcSecret.spec,
    });
    const appliedContainer = await unit(scope, container(oidc.clientId));
    await scope.apply(caddySite, site.key, { spec: site.spec });

    return {
      oidcClientId: oidc.clientId,
      containerChanged: appliedContainer.changed,
    };
  },
});
