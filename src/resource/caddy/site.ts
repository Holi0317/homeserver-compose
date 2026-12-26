import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel } from "../../runtime/model.ts";
import { caddyIngress, INGRESS_KEY, type CaddyDeployStatus } from "./config.ts";
import { SiteSchema } from "./schema.ts";

const SiteSpec = SiteSchema.extend({ preventDestroy: z.boolean().optional() });
const Identity = z.strictObject({ incarnation: z.uuid() });
const INCARNATION = "site/incarnation";
const TARGET = `CaddyIngress/${INGRESS_KEY}`;

/** Each application declares only its own exposure, after applying its upstreams. */
export interface CaddySiteResource {
  key: string;
  spec: z.input<typeof SiteSpec>;
}

function checkKey(key: string, name: string) {
  if (key !== name)
    throw new TerminalError(
      "A CaddySite key must equal its declared site name",
    );
}

export const caddySite = defineModel({
  name: "CaddySite",
  spec: SiteSpec,
  snapshotSpec: ({
    name,
    enabled,
    public: publicSite,
    tailnet,
    preventDestroy,
  }) => ({
    name,
    enabled,
    publicHost: publicSite?.host,
    tailnetHost: tailnet?.host,
    preventDestroy,
  }),
  snapshotError: () =>
    "Caddy site reconciliation failed; inspect the aggregate invocation",
  refresh: {
    handler: async ({
      ctx,
      key,
      spec: { preventDestroy: _preventDestroy, ...site },
    }) => {
      checkKey(key, site.name);
      const incarnation = await ctx.get<string>(INCARNATION);
      const applied =
        incarnation !== null &&
        (await ctx
          .objectClient(caddyIngress, INGRESS_KEY)
          .observeSite({ site, incarnation }));
      return { converged: applied, observed: { applied } };
    },
  },
  apply: {
    handler: async ({
      ctx,
      key,
      spec: { preventDestroy: _preventDestroy, ...site },
    }): Promise<CaddyDeployStatus & { incarnation: string }> => {
      checkKey(key, site.name);
      let incarnation = await ctx.get<string>(INCARNATION);
      if (!incarnation) {
        incarnation = ctx.rand.uuidv4();
        ctx.set(INCARNATION, incarnation);
      }
      const deployment = await ctx
        .objectClient(caddyIngress, INGRESS_KEY)
        .upsertSite({ site, incarnation });
      return { ...deployment, incarnation };
    },
  },
  snapshotApplyResult: ({ incarnation: _incarnation, ...deployment }) =>
    deployment,
  ownership: {
    target: () => TARGET,
    destroySpec: Identity,
    protect: (spec) => spec.preventDestroy === true,
    check: async ({ ctx, key, spec, destroySpec }) => {
      checkKey(key, spec.name);
      if ((await ctx.get<string>(INCARNATION)) !== destroySpec.incarnation)
        throw new TerminalError("Caddy site incarnation changed");
    },
    bind: ({ applied, refreshed }) =>
      refreshed.converged
        ? { kind: "owned", destroySpec: { incarnation: applied.incarnation } }
        : { kind: "unknown" },
    destroy: async ({ ctx, key, spec }) => {
      if ((await ctx.get<string>(INCARNATION)) !== spec.incarnation)
        return { outcome: "blocked", reason: "Caddy site incarnation changed" };
      const receipt = await ctx
        .objectClient(caddyIngress, INGRESS_KEY)
        .removeSite({ name: key, incarnation: spec.incarnation });
      if (receipt.outcome !== "blocked") ctx.clear(INCARNATION);
      return receipt;
    },
  },
});
