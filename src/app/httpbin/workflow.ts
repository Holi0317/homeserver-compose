import { caddyIngress, INGRESS_KEY } from "../../resource/caddy/config.ts";
import { caddySite } from "../../resource/caddy/site.ts";
import { defineWorkflow, type WorkflowScope } from "../../runtime/workflow.ts";
import { applyUnit as unit } from "../unit.ts";
import { container } from "./container.ts";
import { site } from "./site.ts";

export type RunInput = Record<string, never>;

export interface RunSummary {
  digest: string;
  appliedRemoteDigest: string;
  containerChanged: boolean;
  siteChanged: boolean;
}

export const appHttpbin = defineWorkflow({
  name: "AppHttpbin",
  run: async (scope: WorkflowScope, _input: RunInput): Promise<RunSummary> => {
    await scope.call(caddyIngress, INGRESS_KEY, "requireReady");
    const appliedContainer = await unit(scope, container);
    const deployment = await scope.apply(caddySite, site.key, {
      spec: site.spec,
    });
    return {
      digest: deployment.digest,
      appliedRemoteDigest: deployment.remoteDigest,
      containerChanged: appliedContainer.changed,
      siteChanged: deployment.changed,
    };
  },
});
