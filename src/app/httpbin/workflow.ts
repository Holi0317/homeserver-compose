import * as restate from "@restatedev/restate-sdk";
import { caddyConfig } from "../../resource/caddy/config.ts";
import { ingressConfig } from "../caddy/config.ts";
import { tailscaleServe } from "../caddy/tailscale-serve.ts";
import { unit } from "../unit.ts";
import { container } from "./container.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  digest: string;
  appliedRemoteDigest: string;
  containerChanged: boolean;
  tailscaleServeReloaded: boolean;
}

/**
 * Port of workflows/workflow-app-httpbin.yaml. The container is owned by this
 * app; ingressConfig and tailscaleServe remain shared Caddy-side instances.
 */
export const appHttpbin = restate.workflow({
  name: "AppHttpbin",
  handlers: {
    run: async (
      ctx: restate.WorkflowContext,
      _input: RunInput,
    ): Promise<RunSummary> => {
      const appliedContainer = await unit(ctx, container).apply({});

      const config = ctx.objectClient(caddyConfig, ingressConfig.key);
      const rendered = await config.render({ spec: ingressConfig.spec });
      const deployment = await config.apply({ spec: ingressConfig.spec });

      await unit(ctx, tailscaleServe).apply({});
      const reloaded = await unit(ctx, tailscaleServe).apply({
        action: "reload",
        force: true,
      });

      return {
        digest: rendered.digest,
        appliedRemoteDigest: deployment.remoteDigest,
        containerChanged: appliedContainer.changed,
        tailscaleServeReloaded: reloaded.action === "reload",
      };
    },
  },
});
