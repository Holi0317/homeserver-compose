import type * as restate from "@restatedev/restate-sdk";

/** Pair a workflow's durable wait with the shared handler that resolves it. */
export function durableGate(promiseName: string) {
  return {
    wait: async (ctx: restate.WorkflowContext): Promise<void> => {
      await ctx.promise<never>(promiseName).get();
    },
    resolve: async (ctx: restate.WorkflowSharedContext): Promise<void> => {
      await ctx.promise<never>(promiseName).resolve();
    },
  };
}
