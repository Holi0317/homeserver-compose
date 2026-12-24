import * as restate from "@restatedev/restate-sdk";
import { postgresDatabase } from "../../resource/postgres/database.ts";
import { postgresRole } from "../../resource/postgres/role.ts";
import { podmanSecret } from "../../resource/podman/secret.ts";
import { unit } from "../unit.ts";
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
export const appPostgres = restate.workflow({
  name: "AppPostgres",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      _input: RunInput,
    ): Promise<RunSummary> => {
      await unit(ctx, dataDir).apply({});
      await unit(ctx, network).apply({});
      await ctx.objectClient(podmanSecret, superuserSecret.key).apply({
        spec: superuserSecret.spec,
      });
      const appliedContainer = await unit(ctx, container).apply({});
      await unit(ctx, ready).apply({});
      const appliedRole = await ctx.objectClient(postgresRole, role.key).apply({
        spec: role.spec,
      });
      const appliedDatabase = await ctx
        .objectClient(postgresDatabase, database.key)
        .apply({ spec: database.spec });

      return {
        containerChanged: appliedContainer.changed,
        roleChanged: appliedRole.changed,
        databaseChanged: appliedDatabase.changed,
      };
    },
  },
});
