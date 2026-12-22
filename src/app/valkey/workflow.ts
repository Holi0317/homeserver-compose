import * as restate from "@restatedev/restate-sdk";
import { valkeyUser } from "../../resource/valkey/user.ts";
import { unit } from "../unit.ts";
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
export const appValkey = restate.workflow({
  name: "AppValkey",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      _input: RunInput,
    ): Promise<RunSummary> => {
      await unit(ctx, dataDir).apply({});
      await unit(ctx, network).apply({});
      const appliedContainer = await unit(ctx, container).apply({});
      const appliedUser = await ctx.objectClient(valkeyUser, user.key).apply({
        spec: user.spec,
      });
      await unit(ctx, ready).apply({});
      return {
        containerChanged: appliedContainer.changed,
        userChanged: appliedUser.changed,
      };
    },
  },
});
