import * as restate from "@restatedev/restate-sdk";
import { managedFile } from "../file.ts";
import { unit } from "../unit.ts";
import { configDir } from "./config-dir.ts";
import { container } from "./container.ts";
import { dataDir } from "./data-dir.ts";
import { network } from "./network.ts";
import { nodeExporter } from "./node-exporter.ts";
import { scrapeConfig } from "./scrape-config.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  scrapeConfigDigest: string;
  containerChanged: boolean;
  nodeExporterChanged: boolean;
}

/**
 * Port of workflows/workflow-app-victoriametrics.yaml: the metrics network,
 * data and config directories are converged before the scrape config; the
 * VictoriaMetrics and node-exporter containers follow. The swamp workflow
 * applied each quadlet with allowRecreate: false, so the port applies without
 * a forced restart and leaves container convergence to systemd.
 */
export const appVictoriaMetrics = restate.workflow({
  name: "AppVictoriaMetrics",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      _input: RunInput,
    ): Promise<RunSummary> => {
      await unit(ctx, network).apply({});
      await unit(ctx, dataDir).apply({});
      await unit(ctx, configDir).apply({});
      const appliedScrapeConfig = await managedFile(ctx, scrapeConfig).apply();
      const appliedContainer = await unit(ctx, container).apply({});
      const appliedNodeExporter = await unit(ctx, nodeExporter).apply({});

      return {
        scrapeConfigDigest: appliedScrapeConfig.digest,
        containerChanged: appliedContainer.changed,
        nodeExporterChanged: appliedNodeExporter.changed,
      };
    },
  },
});
