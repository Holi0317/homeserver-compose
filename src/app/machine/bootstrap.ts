import * as restate from "@restatedev/restate-sdk";
import { aptPackages } from "../../resource/apt/packages.ts";
import { aptRepository } from "../../resource/apt/repository.ts";
import { terminfo } from "../../resource/terminfo.ts";
import { managedFile } from "../file.ts";
import { unit } from "../unit.ts";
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
import { packages } from "./packages.ts";
import { ghosttyTerminfo } from "./terminfo.ts";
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
  terminfoChanged: boolean;
}

/**
 * Port of workflows/workflow-machine-bootstrap.yaml: the tailscale apt
 * repository (the swamp os-codename data model folded into the repository
 * resource), the base package set, the persistent storage mount, the base
 * OS config files with their drop-in directories, the podman prune pair,
 * the journald size limit with its explicit restart, and the Ghostty
 * terminfo entry. Steps run in the swamp dependency order; on a converged
 * host every step is a probe-only no-op except the journald restart.
 */
export const machineBootstrap = restate.workflow({
  name: "MachineBootstrap",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      _input: RunInput,
    ): Promise<RunSummary> => {
      const repository = await ctx
        .objectClient(aptRepository, tailscaleRepo.key)
        .apply({ spec: tailscaleRepo.spec });
      const pkgs = await ctx.objectClient(aptPackages, packages.key).apply({
        spec: packages.spec,
      });
      const mount = await unit(ctx, persistentMount).apply({});

      const configFilesChanged: string[] = [];
      const unitsChanged: string[] = [];
      const configSteps = [
        [coredumpConfDir, coredumpLimit] as const,
        [journaldConfDir, journaldSize] as const,
        [podmanConfDir, podmanJournaldLogging] as const,
        [podmanRegistriesDir, podmanRegistries] as const,
      ];
      for (const [dir, file] of configSteps) {
        const appliedDir = await unit(ctx, dir).apply({});
        if (appliedDir.changed) unitsChanged.push(dir.key);
        const appliedFile = await managedFile(ctx, file).apply();
        if (appliedFile.changed) configFilesChanged.push(file.key);
      }
      const appliedAutoclean = await managedFile(ctx, aptAutoclean).apply();
      if (appliedAutoclean.changed) {
        configFilesChanged.push(aptAutoclean.key);
      }

      const pruneService = await unit(ctx, podmanPruneService).apply({});
      const pruneTimer = await unit(ctx, podmanPruneTimer).apply({});
      if (pruneService.changed) unitsChanged.push(podmanPruneService.key);
      if (pruneTimer.changed) unitsChanged.push(podmanPruneTimer.key);

      const journald = await unit(ctx, journaldUnit).apply({
        action: "restart",
        force: true,
      });
      const entry = await ctx
        .objectClient(terminfo, ghosttyTerminfo.key)
        .apply({ spec: ghosttyTerminfo.spec });

      return {
        repositoryChanged: repository.changed,
        packagesInstalled: pkgs.installed,
        persistentMountChanged: mount.changed,
        configFilesChanged,
        unitsChanged,
        journaldRestarted: journald.action === "restart",
        terminfoChanged: entry.changed,
      };
    },
  },
});
