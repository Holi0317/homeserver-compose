import { aptPackages } from "../../resource/apt/packages.ts";
import { aptRepository } from "../../resource/apt/repository.ts";
import { defineWorkflow, type WorkflowScope } from "../../runtime/workflow.ts";
import { applyManagedFile as managedFile } from "../file.ts";
import { applyUnit as unit } from "../unit.ts";
import {
  aptAutoclean,
  coredumpLimit,
  journaldSize,
  podmanJournaldLogging,
  podmanRegistries,
} from "./files.ts";
import {
  coredumpConfDir,
  journaldConfDir,
  podmanConfDir,
  podmanRegistriesDir,
} from "./dirs.ts";
import { bootstrapPackages } from "./packages.ts";
import { installGhosttyTerminfo } from "./terminfo.ts";
import { tailscaleRepo } from "./tailscale-repo.ts";
import { journaldUnit, podmanPruneService, podmanPruneTimer } from "./units.ts";
import { persistentMount } from "./mounts.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  repositoryChanged: boolean;
  packagesInstalled: string[];
  persistentMountChanged: boolean;
  /** Remote paths of the config files this run changed. */
  configFilesChanged: string[];
  /** Unit names of the directory-prep and prune units this run changed. */
  unitsChanged: string[];
  /** True when systemd-journald was restarted (swamp restart parity). */
  journaldRestarted: boolean;
}

/**
 * Port of workflows/workflow-machine-bootstrap.yaml: the tailscale apt
 * repository (the swamp os-codename data model folded into the repository
 * resource), the base package set, the persistent storage mount, the base
 * OS config files with their drop-in directories, the podman prune pair,
 * the journald size limit with its explicit restart, and the Ghostty
 * terminfo entry. Steps run in the swamp dependency order. Journald is
 * restarted and terminfo is recompiled on every run.
 */
export const machineBootstrap = defineWorkflow({
  name: "MachineBootstrap",
  run: async (scope: WorkflowScope, _input: RunInput): Promise<RunSummary> => {
    const repository = await scope.apply(aptRepository, tailscaleRepo.key, {
      spec: tailscaleRepo.spec,
    });
    const pkgs = await scope.apply(aptPackages, bootstrapPackages.key, {
      spec: bootstrapPackages.spec,
    });
    const mount = await unit(scope, persistentMount);

    const configFilesChanged: string[] = [];
    const unitsChanged: string[] = [];
    const configSteps = [
      [coredumpConfDir, coredumpLimit] as const,
      [journaldConfDir, journaldSize] as const,
      [podmanConfDir, podmanJournaldLogging] as const,
      [podmanRegistriesDir, podmanRegistries] as const,
    ];
    for (const [dir, file] of configSteps) {
      const appliedDir = await unit(scope, dir);
      if (appliedDir.changed) unitsChanged.push(dir.key);
      const appliedFile = await managedFile(scope, file);
      if (appliedFile.changed) configFilesChanged.push(file.key);
    }
    const appliedAutoclean = await managedFile(scope, aptAutoclean);
    if (appliedAutoclean.changed) {
      configFilesChanged.push(aptAutoclean.key);
    }

    const pruneService = await unit(scope, podmanPruneService);
    const pruneTimer = await unit(scope, podmanPruneTimer);
    if (pruneService.changed) unitsChanged.push(podmanPruneService.key);
    if (pruneTimer.changed) unitsChanged.push(podmanPruneTimer.key);

    const journald = await unit(scope, journaldUnit, {
      action: "restart",
      force: true,
    });
    await installGhosttyTerminfo(scope);

    return {
      repositoryChanged: repository.changed,
      packagesInstalled: pkgs.installed,
      persistentMountChanged: mount.changed,
      configFilesChanged,
      unitsChanged,
      journaldRestarted: journald.action === "restart",
    };
  },
});
