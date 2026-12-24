import * as restate from "@restatedev/restate-sdk";
import { postgresDatabase } from "../../resource/postgres/database.ts";
import { postgresRole } from "../../resource/postgres/role.ts";
import { podmanSecret } from "../../resource/podman/secret.ts";
import { unit } from "../unit.ts";
import { api } from "./api.ts";
import { database } from "./database.ts";
import { dataDir } from "./data-dir.ts";
import { login } from "./login.ts";
import { network } from "./network.ts";
import { role } from "./role.ts";
import { adminPasswordSecret, masterKeySecret } from "./secrets.ts";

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
 * false parity) — the live identity provider is left to systemd. The
 * postgres and ingress networks stay AppPostgres / AppCaddy owned.
 */
export const appZitadel = restate.workflow({
  name: "AppZitadel",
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
      const appliedDataDir = await unit(ctx, dataDir).apply({});
      const appliedNetwork = await unit(ctx, network).apply({});
      await ctx.objectClient(podmanSecret, masterKeySecret.key).apply({
        spec: masterKeySecret.spec,
      });
      await ctx.objectClient(podmanSecret, adminPasswordSecret.key).apply({
        spec: adminPasswordSecret.spec,
      });
      const appliedApi = await unit(ctx, api).apply({});
      const appliedLogin = await unit(ctx, login).apply({});

      return {
        roleChanged: appliedRole.changed,
        databaseChanged: appliedDatabase.changed,
        dataDirChanged: appliedDataDir.changed,
        networkChanged: appliedNetwork.changed,
        apiChanged: appliedApi.changed,
        loginChanged: appliedLogin.changed,
      };
    },
  },
});
