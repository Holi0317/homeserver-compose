import * as restate from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel } from "../../runtime/model.ts";
import { removeFile } from "../file/service.ts";
import type { DestroyResult } from "../../runtime/ownership.ts";
import { sshTarget } from "../ssh/service.ts";
import {
  activateConfig,
  caddyRunning,
  inspectConfig,
  paths,
  renderCandidate,
  resolveBase,
  sameMovedFile,
  withCandidate,
  type Artifact,
  type BoundBase,
} from "./deployment.ts";
import {
  ConfigGlobalArgumentsSchema,
  Identifier,
  InventorySchema,
  SiteSchema,
} from "./schema.ts";
import {
  checkServeTransition,
  difference,
  inspectServe,
  installServeUnit,
  publishServe,
  serveMatches,
  services,
  withdrawServe,
} from "./tailscale-serve.ts";

export const INGRESS_KEY = "ingress";
const CURRENT = "ingress/current";
const PENDING = "ingress/pending";
const CaddyConfigSpecSchema = ConfigGlobalArgumentsSchema.omit({
  inventory: true,
  remote: true,
  timeoutSeconds: true,
}).extend({ ssh: z.string().min(1).optional() });
export type CaddyConfigSpec = z.input<typeof CaddyConfigSpecSchema>;

const MigrationArgs = z.strictObject({ migrate: InventorySchema.optional() });
const BaseInput = MigrationArgs.extend({ spec: CaddyConfigSpecSchema });
const Incarnation = z.uuid();
const SiteInput = z.strictObject({
  site: SiteSchema,
  incarnation: Incarnation,
});
const RemovalInput = z.strictObject({
  name: Identifier,
  incarnation: Incarnation,
});
type Site = z.output<typeof SiteSchema>;
interface Entry {
  site: Site;
  /** Unclaimed legacy seed; only an exact site apply can take it over. */
  incarnation: string | null;
}
interface Desired {
  base: BoundBase;
  entries: Entry[];
  ready: boolean;
  incarnation: string;
}
interface Committed extends Desired {
  active: Artifact;
  backup: Artifact | null;
  serveUnit: {
    source: string;
    identity: string;
    links: Array<{ path: string; identity: string; target: string | null }>;
  } | null;
}
interface Pending {
  before: Committed | null;
  priorActive: Artifact | null;
  next: Desired;
  candidate: Artifact | null;
  restoreSource?: Artifact;
}

export interface CaddyDeployStatus {
  digest: string;
  remoteDigest: string;
  changed: boolean;
}

function terminal(message: string): never {
  throw new restate.TerminalError(message);
}

function singleton(ctx: restate.ObjectSharedContext) {
  if (ctx.key !== INGRESS_KEY)
    terminal(`Use the ${INGRESS_KEY} key for shared Caddy ingress`);
}

function valid<T extends z.ZodType>(schema: T, input: z.input<T>): z.output<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) terminal(z.prettifyError(parsed.error));
  return parsed.data;
}

function inventory(desired: Desired) {
  return valid(InventorySchema, {
    sites: desired.entries.map(({ site }) => site),
  });
}

function matchesSite(left: Site, right: Site) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameFile(a: Artifact | null, b: Artifact | null) {
  return a?.identity === b?.identity && a?.digest === b?.digest;
}

function checkBaseTarget(prior: BoundBase, next: BoundBase) {
  if (
    prior.fingerprint !== next.fingerprint ||
    prior.configDirectory !== next.configDirectory ||
    prior.serviceName !== next.serviceName ||
    prior.ssh !== next.ssh
  ) {
    terminal(
      "The Caddy ingress target or artifact paths changed; review the existing deployment",
    );
  }
}

async function ready(ctx: restate.ObjectSharedContext) {
  singleton(ctx);
  const current = await ctx.get<Committed>(CURRENT);
  if (await ctx.get<Pending>(PENDING))
    terminal(
      "Caddy ingress rollback is unresolved; rerun AppCaddy to recover the last good configuration",
    );
  if (!current?.ready)
    terminal("Apply AppCaddy successfully before declaring a Caddy site");
  return current;
}

async function restore(ctx: restate.ObjectContext, pending: Pending) {
  const { priorActive, candidate, before, next } = pending;
  const base = before?.base ?? next.base;
  const { exec } = sshTarget(ctx, base.ssh);
  const priorInventory = before ? inventory(before) : { sites: [] };
  const priorServices = services(priorInventory);
  const attemptedServices = services(inventory(next));
  const added = difference(attemptedServices, priorServices);
  if (next.ready && added.size)
    await withdrawServe(exec, await inspectServe(exec), added);

  const { active, backup } = paths(base);
  let live = await inspectConfig(ctx, base, active);
  if (
    !sameFile(live, priorActive) &&
    !(pending.restoreSource && sameMovedFile(live, pending.restoreSource))
  ) {
    if (!live || !candidate || !sameMovedFile(live, candidate))
      terminal("Cannot identify the active Caddy configuration for rollback");
    if (priorActive) {
      const previous = await inspectConfig(ctx, base, backup);
      if (previous?.digest !== priorActive.digest)
        terminal("The Caddy rollback file does not match the last good digest");
      ctx.set(PENDING, { ...pending, restoreSource: previous });
      await exec({ run: { argv: ["mv", "-f", "--", backup, active] } });
      live = await inspectConfig(ctx, base, active);
      if (!live || !sameMovedFile(live, previous))
        terminal("Could not verify the restored Caddy configuration");
    } else {
      const removed = await removeFile(ctx, active, {
        ssh: base.ssh,
        identity: live.identity,
      });
      if (removed.outcome === "blocked")
        terminal("Could not remove the failed bootstrap candidate");
      live = null;
    }
  }
  if (candidate && live && (await caddyRunning(exec, base))) {
    await exec({
      run: { argv: ["systemctl", "reload", "--", base.serviceName] },
    });
  }
  if (next.ready && before) {
    await publishServe(exec, await inspectServe(exec), priorServices);
    if (!serveMatches(await inspectServe(exec), priorServices, added))
      terminal("Could not verify the restored Tailscale advertisements");
  }
  if (before && live) {
    const unit = next.ready
      ? await installServeUnit(ctx, base, priorServices)
      : undefined;
    const serveUnit = unit?.artifacts && {
      source: unit.artifacts.source,
      identity: unit.artifacts.identity,
      links: before.serveUnit?.links ?? unit.artifacts.links,
    };
    ctx.set(CURRENT, {
      ...before,
      active: live,
      backup: await inspectConfig(ctx, base, backup),
      serveUnit: serveUnit ?? before.serveUnit,
    });
  }
  ctx.clear(PENDING);
}

async function recover(ctx: restate.ObjectContext) {
  const pending = await ctx.get<Pending>(PENDING);
  if (!pending) return;
  checkBaseTarget(pending.next.base, await resolveBase(ctx, pending.next.base));
  try {
    await restore(ctx, pending);
  } catch {
    terminal(
      "Caddy rollback remains unresolved; verify the active/previous config and local Tailscale Serve state, then rerun AppCaddy",
    );
  }
}

async function reconcile(
  ctx: restate.ObjectContext,
  before: Committed | null,
  next: Desired,
  priorActive: Artifact | null,
): Promise<CaddyDeployStatus> {
  const nextInventory = inventory(next); // All duplicate/alias checks precede activation.
  const candidate = await ctx.run("render-ingress-candidate", () =>
    renderCandidate(next.base, nextInventory),
  );
  const { exec } = sshTarget(ctx, next.base.ssh);
  const running = await caddyRunning(exec, next.base);
  if (next.ready && !running)
    terminal("Caddy must be running before reconciling ingress sites");
  const priorServices = services(before ? inventory(before) : { sites: [] });
  const nextServices = services(nextInventory);
  const removed = difference(priorServices, nextServices);
  const serve = next.ready ? await inspectServe(exec) : null;
  if (serve) checkServeTransition(serve, priorServices, nextServices);

  const apply = async (staged: Artifact | null) => {
    const pending: Pending = { before, priorActive, next, candidate: staged };
    ctx.set(PENDING, pending);
    let step = "withdraw removed Tailscale services";
    try {
      if (serve) await withdrawServe(exec, serve, removed);
      step = "activate and verify Caddy candidate";
      const active = staged
        ? await activateConfig(ctx, next.base, staged, priorActive, running)
        : priorActive!;
      let serveUnit = before?.serveUnit ?? null;
      if (serve) {
        step = "publish and verify Tailscale services";
        await publishServe(exec, serve, nextServices);
        if (!serveMatches(await inspectServe(exec), nextServices, removed))
          terminal("Tailscale services did not converge");
        step = "install the shared Tailscale Serve unit";
        const unit = await installServeUnit(ctx, next.base, nextServices);
        if (!unit.artifacts)
          terminal("The Tailscale Serve unit source was not verified");
        const { source, identity, links } = unit.artifacts;
        const allLinks = new Map(
          serveUnit?.links.map((link) => [link.path, link]),
        );
        for (const link of links) allLinks.set(link.path, link);
        serveUnit = { source, identity, links: [...allLinks.values()] };
        if (!serveMatches(await inspectServe(exec), nextServices, removed))
          terminal(
            "Tailscale services changed while installing the shared unit",
          );
      }
      const backup = await inspectConfig(
        ctx,
        next.base,
        paths(next.base).backup,
      );
      const serveChanged =
        serve !== null && !serveMatches(serve, nextServices, removed);
      ctx.set(CURRENT, {
        ...next,
        active,
        backup,
        serveUnit,
      } satisfies Committed);
      ctx.clear(PENDING);
      return {
        digest: candidate.digest,
        remoteDigest: active.digest,
        changed: staged !== null || serveChanged,
      };
    } catch {
      try {
        await restore(ctx, pending);
      } catch {
        terminal(
          `Caddy ingress could not ${step}; rollback is unresolved, rerun AppCaddy to recover`,
        );
      }
      terminal(
        `Caddy ingress could not ${step}; restored the last good configuration`,
      );
    }
  };
  return candidate.digest === priorActive?.digest
    ? await apply(null)
    : await withCandidate(ctx, next.base, candidate, apply);
}

async function inspectActive(ctx: restate.ObjectContext, current: Committed) {
  checkBaseTarget(current.base, await resolveBase(ctx, current.base));
  return await inspectConfig(ctx, current.base, paths(current.base).active);
}

/** Sole writer for Caddy JSON and the shared Serve unit. No aggregate destroy. */
export const caddyIngress = restate.object({
  name: "CaddyIngress",
  options: { ingressPrivate: true },
  handlers: {
    apply: async (
      ctx: restate.ObjectContext,
      input: z.input<typeof BaseInput>,
    ) => {
      singleton(ctx);
      const { spec, migrate } = valid(BaseInput, input);
      const base = await resolveBase(ctx, spec);
      await recover(ctx);
      const current = await ctx.get<Committed>(CURRENT);
      if (current) checkBaseTarget(current.base, base);
      if (current && migrate)
        terminal(
          "Caddy ingress is already initialized; apply AppCaddy without migration",
        );
      const active = await inspectConfig(ctx, base, paths(base).active);
      if (current && active?.digest !== current.active.digest)
        terminal(
          "Active Caddy configuration differs from the last good digest; review it before applying",
        );
      let entries = current?.entries ?? [];
      if (!current && active) {
        if (!migrate)
          terminal(
            "Existing Caddy configuration found; run the explicit AppCaddy ingress migration first",
          );
        const rendered = await ctx.run("render-legacy-ingress", () =>
          renderCandidate(base, migrate),
        );
        if (rendered.digest !== active.digest)
          terminal(
            "Existing Caddy configuration does not match the explicit migration inventory",
          );
        if (
          !serveMatches(
            await inspectServe(sshTarget(ctx, base.ssh).exec),
            services(migrate),
          )
        )
          terminal(
            "Existing Tailscale advertisements do not match the explicit migration inventory",
          );
        entries = migrate.sites.map((site) => ({ site, incarnation: null }));
      } else if (migrate) {
        terminal("No existing Caddy configuration was found to migrate");
      }
      const running = await caddyRunning(sshTarget(ctx, base.ssh).exec, base);
      return await reconcile(
        ctx,
        current,
        {
          base,
          entries,
          ready: current?.ready === true && running,
          incarnation: current?.incarnation ?? ctx.rand.uuidv4(),
        },
        active,
      );
    },
    finish: async (ctx: restate.ObjectContext) => {
      singleton(ctx);
      await recover(ctx);
      const current = await ctx.get<Committed>(CURRENT);
      if (!current)
        terminal("Apply the Caddy base before enabling ingress sites");
      const active = await inspectActive(ctx, current);
      if (!sameFile(active, current.active))
        terminal("Active Caddy configuration incarnation changed");
      return await reconcile(ctx, current, { ...current, ready: true }, active);
    },
    requireReady: restate.handlers.object.shared(
      async (ctx: restate.ObjectSharedContext) => {
        await ready(ctx);
      },
    ),
    inspectBase: restate.handlers.object.shared(
      async (ctx: restate.ObjectSharedContext) => {
        singleton(ctx);
        const current = await ctx.get<Committed>(CURRENT);
        return current
          ? {
              incarnation: current.incarnation,
              fingerprint: current.base.fingerprint,
              configDirectory: current.base.configDirectory,
              serviceName: current.base.serviceName,
              digest: current.active.digest,
              stable: !(await ctx.get<Pending>(PENDING)),
            }
          : null;
      },
    ),
    observeSite: async (
      ctx: restate.ObjectContext,
      input: z.input<typeof SiteInput>,
    ) => {
      singleton(ctx);
      const { site, incarnation } = valid(SiteInput, input);
      const current = await ctx.get<Committed>(CURRENT);
      if (!current?.ready || (await ctx.get<Pending>(PENDING))) return false;
      if (
        !current.entries.some(
          (entry) =>
            entry.incarnation === incarnation && matchesSite(entry.site, site),
        )
      )
        return false;
      if (!sameFile(await inspectActive(ctx, current), current.active))
        return false;
      const { exec } = sshTarget(ctx, current.base.ssh);
      return (
        (await caddyRunning(exec, current.base)) &&
        serveMatches(await inspectServe(exec), services(inventory(current)))
      );
    },
    upsertSite: async (
      ctx: restate.ObjectContext,
      input: z.input<typeof SiteInput>,
    ) => {
      const { site, incarnation } = valid(SiteInput, input);
      const current = await ready(ctx);
      const prior = current.entries.find(
        (entry) => entry.site.name === site.name,
      );
      if (
        prior &&
        prior.incarnation !== incarnation &&
        (prior.incarnation !== null || !matchesSite(prior.site, site))
      )
        terminal(
          `Site ${site.name} belongs to a different declaration or does not match its legacy seed`,
        );
      const entries = [
        ...current.entries.filter((entry) => entry !== prior),
        { site, incarnation },
      ];
      inventory({ ...current, entries });
      const active = await inspectActive(ctx, current);
      if (!sameFile(active, current.active))
        terminal(
          "Active Caddy configuration incarnation changed; reconcile the base before applying a site",
        );
      const deployment = await reconcile(
        ctx,
        current,
        { ...current, entries },
        active,
      );
      return {
        ...deployment,
        changed:
          deployment.changed ||
          !prior ||
          prior.incarnation !== incarnation ||
          !matchesSite(prior.site, site),
      };
    },
    removeSite: async (
      ctx: restate.ObjectContext,
      input: z.input<typeof RemovalInput>,
    ): Promise<DestroyResult> => {
      const { name, incarnation } = valid(RemovalInput, input);
      singleton(ctx);
      const current = await ctx.get<Committed>(CURRENT);
      if (!current?.ready || (await ctx.get<Pending>(PENDING)))
        return {
          outcome: "blocked",
          reason:
            "Caddy ingress is not ready; reconcile AppCaddy before retirement",
        };
      const prior = current.entries.find((entry) => entry.site.name === name);
      const receipt = `ingress/retired/${name}/${incarnation}`;
      if (!prior && (await ctx.get<boolean>(receipt)))
        return { outcome: "alreadyAbsent" };
      if (prior?.incarnation !== incarnation)
        return {
          outcome: "blocked",
          reason: "Caddy site incarnation could not be verified",
        };
      const active = await inspectActive(ctx, current);
      if (!sameFile(active, current.active))
        return {
          outcome: "blocked",
          reason:
            "Active Caddy configuration incarnation changed; reconcile AppCaddy before retirement",
        };
      await reconcile(
        ctx,
        current,
        {
          ...current,
          entries: current.entries.filter((entry) => entry !== prior),
        },
        active,
      );
      ctx.set(receipt, true);
      return { outcome: "removed" };
    },
  },
});

/** The base claim is protected; site retirement never retires shared artifacts. */
export const caddyConfig = defineModel({
  name: "CaddyConfig",
  spec: CaddyConfigSpecSchema,
  resolveSpec: resolveBase,
  snapshotSpec: ({ fingerprint: _fingerprint, ...spec }) => spec,
  snapshotError: () =>
    "Caddy base reconciliation failed; inspect the aggregate invocation",
  apply: {
    args: MigrationArgs,
    handler: async ({
      ctx,
      key,
      spec: { fingerprint: _fingerprint, ...spec },
      args,
    }): Promise<CaddyDeployStatus> => {
      if (key !== INGRESS_KEY)
        terminal(`Use CaddyConfig/${INGRESS_KEY} for shared ingress`);
      return await ctx
        .objectClient(caddyIngress, INGRESS_KEY)
        .apply({ spec, migrate: args.migrate });
    },
  },
  refresh: {
    handler: async ({ ctx, key, spec }) => {
      if (key !== INGRESS_KEY)
        terminal(`Use CaddyConfig/${INGRESS_KEY} for shared ingress`);
      const observed = await ctx
        .objectClient(caddyIngress, INGRESS_KEY)
        .inspectBase();
      return {
        converged:
          observed?.stable === true &&
          observed.fingerprint === spec.fingerprint &&
          observed.configDirectory === spec.configDirectory &&
          observed.serviceName === spec.serviceName,
        observed,
      };
    },
  },
  ownership: {
    target: ({ fingerprint }) => fingerprint,
    protect: () => true,
    destroySpec: z.strictObject({ incarnation: Incarnation }),
    check: async ({ ctx, destroySpec }) => {
      const current = await ctx
        .objectClient(caddyIngress, INGRESS_KEY)
        .inspectBase();
      if (current?.incarnation !== destroySpec.incarnation)
        terminal("Caddy base incarnation changed");
    },
    bind: ({ refreshed }) =>
      refreshed.observed
        ? {
            kind: "owned",
            destroySpec: { incarnation: refreshed.observed.incarnation },
          }
        : { kind: "unknown" },
  },
});
