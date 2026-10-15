import { createHash } from "node:crypto";
import * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { modelSpecInput, parseModelInput } from "../../lib/model.ts";
import { checkedExec, shlexQuote, TransportNameSchema } from "../../lib/ssh.ts";
import { file } from "../file.ts";
import {
  ConfigGlobalArgumentsSchema,
  InventorySchema,
  type RenderedConfigSchema,
} from "./schema.ts";
import { renderInventory } from "./render.ts";

/**
 * Caddy config resource kind: render + the config-write-and-reload apply
 * chain ported from the swamp-era @holi0317/caddy/config extension.
 * Virtual-object KV replaces swamp resources (config/current,
 * config/<digest>, deployment/current); render determinism matches the
 * swamp renderer exactly (sorted sites/routes/headers -> stable digest).
 */

export const CaddyConfigSpecSchema = ConfigGlobalArgumentsSchema.omit({
  remote: true,
  timeoutSeconds: true,
}).extend({
  ssh: TransportNameSchema.optional(),
  sudo: z.boolean(),
  preventDestroy: z.boolean().optional(),
});

export type CaddyConfigSpec = z.input<typeof CaddyConfigSpecSchema>;
const CaddySpecInputSchema = modelSpecInput(CaddyConfigSpecSchema);
const CaddyDestroyInputSchema = z.strictObject({
  configDirectory: z.string().min(1),
  preventDestroy: z.boolean().optional(),
  ssh: TransportNameSchema.optional(),
  sudo: z.boolean().optional(),
});

export interface CaddyRenderResult {
  digest: string;
  siteNames: string[];
}

export interface CaddyCheckResult {
  converged: boolean;
  observed: {
    rendered: string | null;
    remote: string | null;
    serviceState: string | null;
  };
}

export interface CaddyDeployStatus {
  digest: string;
  remoteDigest: string;
  activePath: string;
  serviceName: string;
  backupPath: string | null;
  rolledBack: boolean;
  appliedAt: string;
}

export interface CaddyConfigResource {
  key: string;
  spec: CaddyConfigSpec;
}

const PREVENT_DESTROY_DEFAULT = true;

type RenderedConfig = z.infer<typeof RenderedConfigSchema>;

export const caddyConfig = restate.object({
  name: "CaddyConfig",
  handlers: {
    render: async (
      ctx: restate.ObjectContext,
      input: z.input<typeof CaddySpecInputSchema>,
    ): Promise<CaddyRenderResult> => {
      const { spec } = parseModelInput(CaddySpecInputSchema, input);
      // Journal-safety: the render/digest pipeline is pure code, but it must
      // run inside ctx.run so replays reuse journaled outputs. Without this,
      // editing the renderer (or zod types) mid-flight diverges every replay.
      return await ctx
        .run(() => {
          InventorySchema.parse(spec.inventory);
          const json = renderInventory(spec.inventory, spec.dynamicDns);
          const digest = createHash("sha256").update(json).digest("hex");
          const siteNames = (spec.inventory.sites ?? [])
            .filter((site) => site.enabled)
            .map((site) => site.name);
          return { digest, siteNames, json };
        })
        .then((result) => {
          ctx.set("config/current", result);
          ctx.set(`config/${result.digest}`, result);
          return { digest: result.digest, siteNames: result.siteNames };
        });
    },

    check: async (
      ctx: restate.ObjectContext,
      input: z.input<typeof CaddySpecInputSchema>,
    ): Promise<CaddyCheckResult> => {
      const { spec } = parseModelInput(CaddySpecInputSchema, input);
      const current = await ctx.get<RenderedConfig>("config/current");
      const svc = shlexQuote(spec.serviceName);
      const activePath = `${spec.configDirectory}/caddy.json`;
      const remote = await ctx.run(() =>
        checkedExec(`sha256sum ${shlexQuote(activePath)}`, {
          ssh: spec.ssh,
          sudo: spec.sudo,
          okExitCodes: "any",
        }),
      );
      const state = await ctx.run(() =>
        checkedExec(`systemctl show ${svc} --property=LoadState --value`, {
          ssh: spec.ssh,
          sudo: spec.sudo,
          okExitCodes: "any",
        }),
      );
      const remoteDigest =
        remote.exitCode === 0
          ? (remote.stdout.trim().split(/\s+/)[0] ?? null)
          : null;
      const serviceState = state.stdout.trim() || null;
      const converged =
        current !== null &&
        remoteDigest !== null &&
        remoteDigest === current.digest &&
        serviceState !== "not-found";
      return {
        converged,
        observed: {
          rendered: current?.digest ?? null,
          remote: remoteDigest,
          serviceState,
        },
      };
    },

    apply: async (
      ctx: restate.ObjectContext,
      input: z.input<typeof CaddySpecInputSchema>,
    ): Promise<CaddyDeployStatus> => {
      const { spec } = parseModelInput(CaddySpecInputSchema, input);
      const current = await ctx.get<RenderedConfig>("config/current");
      if (
        current === null ||
        typeof current.json !== "string" ||
        typeof current.digest !== "string"
      ) {
        throw new TerminalError(
          "No rendered Caddy configuration; call render first",
        );
      }
      const { digest, json } = current;

      const configDir = spec.configDirectory;
      const candidatePath = `${configDir}/caddy.json.next`;
      const activePath = `${configDir}/caddy.json`;
      const previousPath = `${configDir}/caddy.json.previous`;
      const svc = shlexQuote(spec.serviceName);
      const qCandidate = shlexQuote(candidatePath);

      const loadState = await ctx.run(() =>
        checkedExec(`systemctl show ${svc} --property=LoadState --value`, {
          ssh: spec.ssh,
          sudo: spec.sudo,
          okExitCodes: "any",
        }),
      );
      const serviceAvailable =
        loadState.exitCode === 0 && loadState.stdout.trim() !== "not-found";

      let activated = false;
      let hadPrevious = false;

      try {
        await ctx.run(() =>
          checkedExec(
            `install -d -o 0 -g 1000 -m 0750 ${shlexQuote(configDir)}`,
            { ssh: spec.ssh, sudo: spec.sudo },
          ),
        );
        await ctx.objectClient(file, candidatePath).apply({
          spec: {
            ssh: spec.ssh,
            content: json,
            sudo: spec.sudo,
            mode: "0644",
          },
        });

        const validate = await ctx.run(() =>
          checkedExec(
            [
              "podman",
              "run",
              "--rm",
              "--volume",
              `${candidatePath}:/etc/caddy/caddy.json:ro,Z`,
              "--secret",
              "cloudflare-api-token,type=env,target=CLOUDFLARE_API_TOKEN",
              spec.caddyImage,
              "caddy",
              "validate",
              "--config",
              "/etc/caddy/caddy.json",
            ]
              .map(shlexQuote)
              .join(" "),
            {
              ssh: spec.ssh,
              sudo: spec.sudo,
              timeoutSec: 300,
              okExitCodes: "any",
            },
          ),
        );
        if (validate.exitCode !== 0) {
          throw new TerminalError(
            `Remote host rejected the Caddy candidate:\n${validate.stderr}`,
          );
        }

        const previousState = await ctx.run(() =>
          checkedExec(`test -f ${shlexQuote(activePath)}`, {
            ssh: spec.ssh,
            sudo: spec.sudo,
            okExitCodes: [0, 1],
          }),
        );
        hadPrevious = previousState.exitCode === 0;
        await ctx.run(() =>
          checkedExec(
            hadPrevious
              ? `cp -f ${shlexQuote(activePath)} ${shlexQuote(previousPath)}`
              : `rm -f ${shlexQuote(previousPath)}`,
            { ssh: spec.ssh, sudo: spec.sudo },
          ),
        );

        await ctx.run(() =>
          checkedExec(`mv -f ${qCandidate} ${shlexQuote(activePath)}`, {
            ssh: spec.ssh,
            sudo: spec.sudo,
          }),
        );
        activated = true;

        if (serviceAvailable) {
          await ctx.run(() =>
            checkedExec(`systemctl reload ${svc}`, {
              ssh: spec.ssh,
              sudo: spec.sudo,
            }),
          );
        }

        const digestResult = await ctx.run(() =>
          checkedExec(`sha256sum ${shlexQuote(activePath)}`, {
            ssh: spec.ssh,
            sudo: spec.sudo,
          }),
        );
        const remoteDigest = digestResult.stdout.trim().split(/\s+/)[0];
        if (remoteDigest !== digest) {
          throw new TerminalError(
            `Active Caddy digest ${remoteDigest} != rendered digest ${digest}`,
          );
        }

        const status: CaddyDeployStatus = {
          digest,
          remoteDigest,
          activePath,
          serviceName: spec.serviceName,
          backupPath: hadPrevious ? previousPath : null,
          rolledBack: false,
          appliedAt: new Date(await ctx.date.now()).toISOString(),
        };
        ctx.set("deployment/current", status);
        return status;
      } catch (error) {
        if (activated) {
          const rollbackCommand = hadPrevious
            ? `mv -f ${shlexQuote(previousPath)} ${shlexQuote(activePath)}`
            : `rm -f ${shlexQuote(activePath)}`;
          try {
            await ctx.run(() =>
              checkedExec(rollbackCommand, { ssh: spec.ssh, sudo: spec.sudo }),
            );
            if (serviceAvailable) {
              await ctx.run(() =>
                checkedExec(`systemctl reload ${svc}`, {
                  ssh: spec.ssh,
                  sudo: spec.sudo,
                  okExitCodes: "any",
                }),
              );
            }
          } catch (rollbackError) {
            throw new TerminalError(
              `apply failed and rollback failed: ${String(error)}; rollback: ${String(rollbackError)}`,
            );
          }
        }
        throw error;
      } finally {
        try {
          await ctx.run(() =>
            checkedExec(`rm -f ${qCandidate}`, {
              ssh: spec.ssh,
              sudo: spec.sudo,
              okExitCodes: "any",
            }),
          );
        } catch {
          // Leaving a stale caddy.json.next on a host outage is harmless and
          // the next apply removes it before staging a new candidate.
        }
      }
    },

    destroy: async (
      ctx: restate.ObjectContext,
      input: z.input<typeof CaddyDestroyInputSchema>,
    ): Promise<{ destroyed: boolean; restoredPrevious: boolean }> => {
      const opts = parseModelInput(CaddyDestroyInputSchema, input);
      const prevent = opts.preventDestroy ?? PREVENT_DESTROY_DEFAULT;
      if (prevent) {
        throw new TerminalError(
          `destroy prevented for ${ctx.key} (public ingress config)`,
        );
      }
      const sudo = opts.sudo ?? true;
      const activePath = `${opts.configDirectory}/caddy.json`;
      const previousPath = `${opts.configDirectory}/caddy.json.previous`;
      const hadPrevious = await ctx.run(() =>
        checkedExec(`test -f ${shlexQuote(previousPath)}`, {
          ssh: opts.ssh,
          sudo,
          okExitCodes: [0, 1],
        }),
      );
      await ctx.run(() =>
        checkedExec(
          hadPrevious.exitCode === 0
            ? `mv -f ${shlexQuote(previousPath)} ${shlexQuote(activePath)}`
            : `rm -f ${shlexQuote(activePath)}`,
          { ssh: opts.ssh, sudo },
        ),
      );
      return { destroyed: true, restoredPrevious: hadPrevious.exitCode === 0 };
    },
  },
});
