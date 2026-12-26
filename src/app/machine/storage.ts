import { aptPackages } from "../../resource/apt/packages.ts";
import { defineWorkflow, type WorkflowScope } from "../../runtime/workflow.ts";
import { applyManagedFile as managedFile } from "../file.ts";
import { applyUnit as unit } from "../unit.ts";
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
export const machineStorage = defineWorkflow({
  name: "MachineStorage",
  run: async (scope: WorkflowScope, _input: RunInput): Promise<RunSummary> => {
    const pkgs = await scope.apply(aptPackages, storagePackages.key, {
      spec: storagePackages.spec,
    });
    const credentials = await managedFile(scope, storageboxCredentials);
    const mount = await unit(scope, mediaMount);

    return {
      packagesInstalled: pkgs.installed,
      credentialsChanged: credentials.changed,
      mediaMountChanged: mount.changed,
    };
  },
});
