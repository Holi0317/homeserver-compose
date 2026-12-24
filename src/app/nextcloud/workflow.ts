import * as restate from "@restatedev/restate-sdk";
import { podmanSecret } from "../../resource/podman/secret.ts";
import { postgresDatabase } from "../../resource/postgres/database.ts";
import { postgresRole } from "../../resource/postgres/role.ts";
import { database } from "./database.ts";
import { dbSecret } from "./db-secret.ts";
import { role } from "./role.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  roleChanged: boolean;
  databaseChanged: boolean;
  secretId: string;
}

/**
 * Port of workflows/workflow-app-nextcloud.yaml: the role is converged
 * before the database (its owner must exist), and the database before the
 * Podman secret, matching the swamp step dependencies. This is the
 * placeholder provisioner for the Nextcloud stack — the container,
 * datadir, and ingress remain future waves.
 */
export const appNextcloud = restate.workflow({
  name: "AppNextcloud",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      _input: RunInput,
    ): Promise<RunSummary> => {
      const appliedRole = await ctx.objectClient(postgresRole, role.key).apply({
        spec: role.spec,
      });
      const appliedDatabase = await ctx
        .objectClient(postgresDatabase, database.key)
        .apply({ spec: database.spec });
      const appliedSecret = await ctx
        .objectClient(podmanSecret, dbSecret.key)
        .apply({ spec: dbSecret.spec });

      return {
        roleChanged: appliedRole.changed,
        databaseChanged: appliedDatabase.changed,
        secretId: appliedSecret.secretId,
      };
    },
  },
});
