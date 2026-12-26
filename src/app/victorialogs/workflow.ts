import { defineWorkflow, type WorkflowScope } from "../../runtime/workflow.ts";
import { applyManagedFile as managedFile } from "../file.ts";
import { applyUnit as unit } from "../unit.ts";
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
export const appVictoriaLogs = defineWorkflow({
  name: "AppVictoriaLogs",
  run: async (scope: WorkflowScope, _input: RunInput): Promise<RunSummary> => {
    await unit(scope, dataDir);
    await unit(scope, configDir);
    const appliedVectorConfig = await managedFile(scope, vectorConfig);
    const appliedContainer = await unit(scope, container);
    const appliedLogShipper = await unit(scope, logShipper);

    return {
      vectorConfigDigest: appliedVectorConfig.digest,
      containerChanged: appliedContainer.changed,
      logShipperChanged: appliedLogShipper.changed,
    };
  },
});
