import * as restate from "@restatedev/restate-sdk";
import { aptPackages } from "../../resource/apt/packages.ts";
import { managedFile } from "../file.ts";
import { unit } from "../unit.ts";
import { mediaMount } from "./mounts.ts";
import { storagePackages } from "./packages.ts";
import { storageboxCredentials } from "./storage-credentials.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  packagesInstalled: string[];
  credentialsChanged: boolean;
  mediaMountChanged: boolean;
}

/**
 * Port of workflows/workflow-machine-storage.yaml: the storage package set
 * (cifs-utils), the CIFS credentials file rendered from 1Password, and the
 * Storage Box media mount. The mount apply carries no forced restart
 * (swamp allowRecreate: false parity), so a converged run never touches the
 * live CIFS session.
 */
export const machineStorage = restate.workflow({
  name: "MachineStorage",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      _input: RunInput,
    ): Promise<RunSummary> => {
      const pkgs = await ctx
        .objectClient(aptPackages, storagePackages.key)
        .apply({ spec: storagePackages.spec });
      const credentials = await managedFile(ctx, storageboxCredentials).apply();
      const mount = await unit(ctx, mediaMount).apply({});

      return {
        packagesInstalled: pkgs.installed,
        credentialsChanged: credentials.changed,
        mediaMountChanged: mount.changed,
      };
    },
  },
});
