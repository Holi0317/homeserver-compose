import { caddyIngress, INGRESS_KEY } from "../../resource/caddy/config.ts";
import { caddySite } from "../../resource/caddy/site.ts";
import { postgresDatabase } from "../../resource/postgres/database.ts";
import { postgresRole } from "../../resource/postgres/role.ts";
import { podmanSecret } from "../../resource/podman/secret.ts";
import { defineWorkflow, type WorkflowScope } from "../../runtime/workflow.ts";
import { applyUnit as unit } from "../unit.ts";
import { api } from "./api.ts";
import { database } from "./database.ts";
import { dataDir } from "./data-dir.ts";
import { login } from "./login.ts";
import { network } from "./network.ts";
import { role } from "./role.ts";
import { adminPasswordSecret, masterKeySecret } from "./secrets.ts";
import { site } from "./site.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  roleChanged: boolean;
  databaseChanged: boolean;
  dataDirChanged: boolean;
  networkChanged: boolean;
  apiChanged: boolean;
  loginChanged: boolean;
}

/**
 * Port of workflows/workflow-app-zitadel.yaml: the db job converges the
 * Zitadel PostgreSQL role then database; the state job converges the
 * protected bootstrap directory and the private network; the runtime job
 * then converges the API container (which owns first-instance init and
 * the login-client PAT) followed by the Login UI bound to that PAT.
 * Quadlet/unit applies carry no forced restart (swamp allowRecreate:
 * false parity). Publish the public ingress site after both units are applied.
 * AppPostgres and AppCaddy still own their shared networks.
 */
export const appZitadel = defineWorkflow({
  name: "AppZitadel",
  run: async (scope: WorkflowScope, _input: RunInput): Promise<RunSummary> => {
    await scope.call(caddyIngress, INGRESS_KEY, "requireReady");
    const appliedRole = await scope.apply(postgresRole, role.key, {
      spec: role.spec,
    });
    const appliedDatabase = await scope.apply(postgresDatabase, database.key, {
      spec: database.spec,
    });
    const appliedDataDir = await unit(scope, dataDir);
    const appliedNetwork = await unit(scope, network);
    await scope.apply(podmanSecret, masterKeySecret.key, {
      spec: masterKeySecret.spec,
    });
    await scope.apply(podmanSecret, adminPasswordSecret.key, {
      spec: adminPasswordSecret.spec,
    });
    const appliedApi = await unit(scope, api);
    const appliedLogin = await unit(scope, login);
    await scope.apply(caddySite, site.key, { spec: site.spec });

    return {
      roleChanged: appliedRole.changed,
      databaseChanged: appliedDatabase.changed,
      dataDirChanged: appliedDataDir.changed,
      networkChanged: appliedNetwork.changed,
      apiChanged: appliedApi.changed,
      loginChanged: appliedLogin.changed,
    };
  },
});
