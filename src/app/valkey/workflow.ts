import { valkeyUser } from "../../resource/valkey/user.ts";
import { defineWorkflow, type WorkflowScope } from "../../runtime/workflow.ts";
import { applyUnit as unit } from "../unit.ts";
import { container } from "./container.ts";
import { dataDir } from "./data-dir.ts";
import { network } from "./network.ts";
import { ready } from "./ready.ts";
import { user } from "./user.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  containerChanged: boolean;
  userChanged: boolean;
}

/**
 * Port of workflows/workflow-app-valkey.yaml: the data directory and network
 * are converged before the container; the default ACL user and the oneshot
 * readiness gate follow it. Quadlet applies carry no forced restart (swamp
 * allowRecreate: false parity) — the shared cache container is left to
 * systemd, and the readiness gate blocks until an authenticated PONG.
 */
export const appValkey = defineWorkflow({
  name: "AppValkey",
  run: async (scope: WorkflowScope, _input: RunInput): Promise<RunSummary> => {
    await unit(scope, dataDir);
    await unit(scope, network);
    const appliedContainer = await unit(scope, container);
    const appliedUser = await scope.apply(valkeyUser, user.key, {
      spec: user.spec,
    });
    await unit(scope, ready);
    return {
      containerChanged: appliedContainer.changed,
      userChanged: appliedUser.changed,
    };
  },
});
