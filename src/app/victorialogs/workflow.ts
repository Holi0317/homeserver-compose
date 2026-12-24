import * as restate from "@restatedev/restate-sdk";
import { managedFile } from "../file.ts";
import { unit } from "../unit.ts";
import { configDir } from "./config-dir.ts";
import { container } from "./container.ts";
import { dataDir } from "./data-dir.ts";
import { logShipper } from "./log-shipper.ts";
import { vectorConfig } from "./vector-config.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  vectorConfigDigest: string;
  containerChanged: boolean;
  logShipperChanged: boolean;
}

/**
 * Port of workflows/workflow-app-victorialogs.yaml: the VictoriaLogs data
 * and Vector config directories converge before the vector.yml pipeline;
 * the VictoriaLogs container follows its data dir, and the log shipper
 * lands last. The metrics network stays AppVictoriaMetrics-owned; the
 * containers' systemd Requires tie them to it. Quadlets apply without a
 * forced restart, matching the swamp apply's allowRecreate: false.
 */
export const appVictoriaLogs = restate.workflow({
  name: "AppVictoriaLogs",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      _input: RunInput,
    ): Promise<RunSummary> => {
      await unit(ctx, dataDir).apply({});
      await unit(ctx, configDir).apply({});
      const appliedVectorConfig = await managedFile(ctx, vectorConfig).apply();
      const appliedContainer = await unit(ctx, container).apply({});
      const appliedLogShipper = await unit(ctx, logShipper).apply({});

      return {
        vectorConfigDigest: appliedVectorConfig.digest,
        containerChanged: appliedContainer.changed,
        logShipperChanged: appliedLogShipper.changed,
      };
    },
  },
});
