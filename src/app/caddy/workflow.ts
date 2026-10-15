import * as restate from "@restatedev/restate-sdk";
import { durableGate } from "../../lib/human-gate.ts";
import { systemdUnit } from "../../resource/systemd/unit.ts";
import { caddyConfig } from "../../resource/caddy/config.ts";
import { podmanSecret } from "../../resource/podman/secret.ts";
import { file } from "../../resource/file.ts";
import { cloudflareSecret } from "./cloudflare-secret.ts";
import { imageBuild, containerfile } from "./image-build.ts";
import { network } from "./network.ts";
import { dataDir } from "./data-dir.ts";
import { configDir } from "./config-dir.ts";
import { container } from "./container.ts";
import { tailscaleServe } from "./tailscale-serve.ts";
import { ingressConfig } from "./config.ts";

const appCaddyGate = durableGate("apply-confirmed");

export interface RunInput {
  /**
   * True forces a full container restart after config apply (simulate an
   * image change); default mirrors the swamp DAG, which does not restart
   * caddy when its unit content is unchanged — the reload does the work.
   */
  restartContainer: boolean;
}

export interface RunSummary {
  digest: string;
  appliedRemoteDigest: string;
  containerRestarted: boolean;
  imageRebuilt: boolean;
}

/** Converge one unit instance; process options live at call sites. */
function unit(
  ctx: restate.WorkflowContext,
  resource: { key: string; spec: { preventDestroy?: boolean } },
) {
  return {
    apply: (opts: {
      action?: "start" | "restart" | "reload";
      force?: boolean;
    }) =>
      ctx.objectClient(systemdUnit, resource.key).apply({
        spec: resource.spec,
        ...opts,
      }),
  };
}

/**
 * Port of workflows/workflow-app-caddy.yaml — hand-written sequential
 * convergence shadowing the swamp DAG order (shared roots first, image
 * build sidechain, then the human gate, config write + reload chain,
 * container, tailscale-serve). The gate stands in for the planned
 * Tailscale re-auth pause: run() suspends on the un-resolved durable
 * promise until `AppCaddy/{key}/confirm` is posted to the ingress.
 */
export const appCaddy = restate.workflow({
  name: "AppCaddy",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      input: RunInput,
    ): Promise<RunSummary> => {
      // Shared roots (swamp DAG: ingress-network, data-dir, secret, config-dir).
      await unit(ctx, network).apply({ action: "start" });
      await unit(ctx, dataDir).apply({ action: "start" });
      await ctx.objectClient(podmanSecret, cloudflareSecret.key).apply({
        spec: cloudflareSecret.spec,
      });
      await unit(ctx, configDir).apply({ action: "start" });

      // Image-build sidechain: refresh the build context file, then
      // rebuild (swamp: caddy-build-context -> install -> image-build
      // apply -> image-refresh RESTART).
      await ctx.objectClient(file, containerfile.key).apply({
        spec: containerfile.spec,
      });
      await unit(ctx, imageBuild).apply({ force: true, action: "restart" });

      // Human gate (Tailscale re-auth stand-in).
      await appCaddyGate.wait(ctx);

      // Config write + reload chain.
      const config = ctx.objectClient(caddyConfig, ingressConfig.key);
      const rendered = await config.render({ spec: ingressConfig.spec });
      const deployment = await config.apply({ spec: ingressConfig.spec });

      // Container + tailscale-serve.
      const appliedContainer = await unit(ctx, container).apply({
        action: input.restartContainer ? "restart" : "start",
      });
      await unit(ctx, tailscaleServe).apply({ action: "reload" });

      return {
        digest: rendered.digest,
        appliedRemoteDigest: deployment.remoteDigest,
        containerRestarted: appliedContainer.action === "restart",
        imageRebuilt: true,
      };
    },

    /** Resolve the human gate (called manually over HTTP ingress). */
    confirm: async (ctx: restate.WorkflowSharedContext) => {
      await appCaddyGate.resolve(ctx);
      return { resolved: true };
    },
  },
});
