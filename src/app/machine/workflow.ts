import * as restate from "@restatedev/restate-sdk";
import { appCaddy } from "../caddy/workflow.ts";
import { appGrafana } from "../grafana/workflow.ts";
import { appJellyfin } from "../jellyfin/workflow.ts";
import { appNextcloud } from "../nextcloud/workflow.ts";
import { appPostgres } from "../postgres/workflow.ts";
import { appValkey } from "../valkey/workflow.ts";
import { appVictoriaLogs } from "../victorialogs/workflow.ts";
import { appVictoriaMetrics } from "../victoriametrics/workflow.ts";
import { appZitadel } from "../zitadel/workflow.ts";
import { machineBootstrap } from "./bootstrap.ts";
import { machineStorage } from "./storage.ts";

export interface RunInput {
  /**
   * Run-scoped id that keys the child workflow invocations (per the lab-49q
   * convention: workflow ids are single-use, so every machine run needs a
   * fresh one, e.g. `machine-20261221-a`).
   */
  runId: string;
}

/**
 * Port of workflows/workflow-machine.yaml — the canonical machine converge
 * DAG. The dependency edges follow the swamp workflow exactly:
 *
 *   bootstrap -> storage, caddy, postgres, valkey, victoriametrics
 *   caddy + postgres             -> zitadel
 *   victoriametrics              -> victorialogs
 *   postgres + storage           -> nextcloud
 *   caddy + storage              -> jellyfin
 *   caddy + postgres + vm + zitadel -> grafana
 *
 * Each child is one of the per-app Restate workflows; per-resource results
 * live in the child invocations and their resource snapshots.
 */
export const machine = restate.workflow({
  name: "Machine",
  handlers: {
    run: async (ctx: restate.WorkflowContext, input: RunInput) => {
      const id = (child: string) => `${input.runId}/${child}`;
      await ctx.workflowClient(machineBootstrap, id("bootstrap")).run({});

      await restate.RestatePromise.all([
        ctx.workflowClient(machineStorage, id("storage")).run({}),
        ctx.workflowClient(appCaddy, id("caddy")).run({
          restartContainer: false,
        }),
        ctx.workflowClient(appPostgres, id("postgres")).run({}),
        ctx.workflowClient(appValkey, id("valkey")).run({}),
        ctx.workflowClient(appVictoriaMetrics, id("victoriametrics")).run({}),
      ]);

      await restate.RestatePromise.all([
        ctx.workflowClient(appZitadel, id("zitadel")).run({}),
        ctx.workflowClient(appVictoriaLogs, id("victorialogs")).run({}),
        ctx.workflowClient(appNextcloud, id("nextcloud")).run({}),
        ctx.workflowClient(appJellyfin, id("jellyfin")).run({}),
      ]);

      await ctx.workflowClient(appGrafana, id("grafana")).run({});
    },
  },
});
