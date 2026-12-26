import { postgresDatabase } from "../../resource/postgres/database.ts";
import { postgresRole } from "../../resource/postgres/role.ts";
import { podmanSecret } from "../../resource/podman/secret.ts";
import { defineWorkflow, type WorkflowScope } from "../../runtime/workflow.ts";
import { applyUnit as unit } from "../unit.ts";
import { container } from "./container.ts";
import { database } from "./database.ts";
import { dataDir } from "./data-dir.ts";
import { network } from "./network.ts";
import { ready } from "./ready.ts";
import { role } from "./role.ts";
import { superuserSecret } from "./superuser-secret.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  containerChanged: boolean;
  roleChanged: boolean;
  databaseChanged: boolean;
}

/**
 * Port of workflows/workflow-app-postgres.yaml: the data directory and
 * network are converged before the container; the oneshot readiness gate
 * blocks until pg_isready answers; only then are the bootstrap role and
 * database adopted. Quadlet applies carry no forced restart (swamp
 * allowRecreate: false parity) — this database is shared with live clients,
 * so container convergence is left to systemd.
 */
export const appPostgres = defineWorkflow({
  name: "AppPostgres",
  run: async (scope: WorkflowScope, _input: RunInput): Promise<RunSummary> => {
    await unit(scope, dataDir);
    await unit(scope, network);
    await scope.apply(podmanSecret, superuserSecret.key, {
      spec: superuserSecret.spec,
    });
    const appliedContainer = await unit(scope, container);
    await unit(scope, ready);
    const appliedRole = await scope.apply(postgresRole, role.key, {
      spec: role.spec,
    });
    const appliedDatabase = await scope.apply(postgresDatabase, database.key, {
      spec: database.spec,
    });

    return {
      containerChanged: appliedContainer.changed,
      roleChanged: appliedRole.changed,
      databaseChanged: appliedDatabase.changed,
    };
  },
});
