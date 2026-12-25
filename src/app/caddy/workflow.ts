import * as restate from "@restatedev/restate-sdk";
import { caddyConfig } from "../../resource/caddy/config.ts";
import { file } from "../../resource/file/service.ts";
import { podmanSecret } from "../../resource/podman/secret.ts";
import { unit } from "../unit.ts";
import { cloudflareSecret } from "./cloudflare-secret.ts";
import { configDir } from "./config-dir.ts";
import { ingressConfig } from "./config.ts";
import { container } from "./container.ts";
import { dataDir } from "./data-dir.ts";
import { containerfile, imageBuild } from "./image-build.ts";
import { network } from "./network.ts";
import { tailscaleServe } from "./tailscale-serve.ts";

export interface RunInput {
  /**
   * True forces a full container restart after config apply (for example,
   * after an image change). Otherwise the config apply reloads Caddy without
   * restarting its container, matching the Swamp DAG.
   */
  restartContainer: boolean;
}

export interface RunSummary {
  digest: string;
  appliedRemoteDigest: string;
  containerRestarted: boolean;
  imageRebuilt: boolean;
  tailscaleServeReloaded: boolean;
}

/**
 * Port of workflows/workflow-app-caddy.yaml: shared roots and the image-build
 * sidechain, followed by config validation/activation/reload, the container,
 * and Tailscale Serve apply/reload.
 */
export const appCaddy = restate.workflow({
  name: "AppCaddy",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      input: RunInput,
    ): Promise<RunSummary> => {
      await unit(ctx, network).apply({});
      await unit(ctx, dataDir).apply({});
      await ctx.objectClient(podmanSecret, cloudflareSecret.key).apply({
        spec: cloudflareSecret.spec,
      });
      await unit(ctx, configDir).apply({});

      await ctx.objectClient(file, containerfile.key).apply({
        spec: containerfile.spec,
      });
      const rebuilt = await unit(ctx, imageBuild).apply({
        action: "restart",
        force: true,
      });

      const config = ctx.objectClient(caddyConfig, ingressConfig.key);
      const rendered = await config.render({ spec: ingressConfig.spec });
      const deployment = await config.apply({ spec: ingressConfig.spec });

      const appliedContainer = await unit(ctx, container).apply({
        action: input.restartContainer ? "restart" : "start",
        force: input.restartContainer,
      });
      await unit(ctx, tailscaleServe).apply({});
      const reloaded = await unit(ctx, tailscaleServe).apply({
        action: "reload",
        force: true,
      });

      return {
        digest: rendered.digest,
        appliedRemoteDigest: deployment.remoteDigest,
        containerRestarted: appliedContainer.action === "restart",
        imageRebuilt: rebuilt.action === "restart",
        tailscaleServeReloaded: reloaded.action === "reload",
      };
    },
  },
});
