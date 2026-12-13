import { createHash } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel } from "../../lib/model.ts";
import { shlexQuote } from "../../lib/ssh.ts";
import { sshTarget } from "../ssh.ts";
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
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  sudo: z.boolean(),
  preventDestroy: z.boolean().optional(),
});

export type CaddyConfigSpec = z.input<typeof CaddyConfigSpecSchema>;

export interface CaddyRenderResult {
  digest: string;
  siteNames: string[];
}

export interface CaddyRefreshResult {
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
  candidatePath: string;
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

export const caddyConfig = defineModel({
  name: "CaddyConfig",
  spec: CaddyConfigSpecSchema,
  // Rendered configuration is already durable under config/* in this object.
  snapshotSpec: (spec) => ({ ...spec }),

  refresh: {
    handler: async ({ ctx, spec }): Promise<CaddyRefreshResult> => {
      const current = await ctx.get<RenderedConfig>("config/current");
      const svc = shlexQuote(spec.serviceName);
      const activePath = `${spec.configDirectory}/caddy.json`;
      const target = sshTarget(ctx, spec.ssh);
      const remote = await target.exec({
        command: `sha256sum ${shlexQuote(activePath)}`,
        sudo: spec.sudo,
        okExitCodes: "any",
      });
      const state = await target.exec({
        command: `systemctl show ${svc} --property=LoadState --value`,
        sudo: spec.sudo,
        okExitCodes: "any",
      });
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
  },

  apply: {
    handler: async ({ ctx, spec }): Promise<CaddyDeployStatus> => {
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
      const target = sshTarget(ctx, spec.ssh);

      const loadState = await target.exec({
        command: `systemctl show ${svc} --property=LoadState --value`,
        sudo: spec.sudo,
        okExitCodes: "any",
      });
      const serviceLoadState = loadState.stdout.trim();
      if (loadState.exitCode !== 0 || serviceLoadState.length === 0) {
        throw new TerminalError(
          `Failed to inspect Caddy service ${spec.serviceName}: ${loadState.stderr}`,
        );
      }
      const serviceAvailable = serviceLoadState !== "not-found";

      let activated = false;
      let hadPrevious = false;

      try {
        await target.exec({
          command: `install -d -o 0 -g 1000 -m 0750 ${shlexQuote(configDir)}`,
          sudo: spec.sudo,
        });
        await ctx.objectClient(file, candidatePath).apply({
          spec: {
            ssh: spec.ssh,
            content: json,
            sudo: spec.sudo,
            mode: "0644",
          },
        });

        const validate = await target.exec({
          command: [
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
          sudo: spec.sudo,
          timeoutSec: 300,
          okExitCodes: "any",
        });
        if (validate.exitCode !== 0) {
          throw new TerminalError(
            `Remote host rejected the Caddy candidate:\n${validate.stderr}`,
          );
        }

        const previousState = await target.exec({
          command: `test -f ${shlexQuote(activePath)}`,
          sudo: spec.sudo,
          okExitCodes: [0, 1],
        });
        hadPrevious = previousState.exitCode === 0;
        await target.exec({
          command: hadPrevious
            ? `cp -f ${shlexQuote(activePath)} ${shlexQuote(previousPath)}`
            : `rm -f ${shlexQuote(previousPath)}`,
          sudo: spec.sudo,
        });

        await target.exec({
          command: `mv -f ${qCandidate} ${shlexQuote(activePath)}`,
          sudo: spec.sudo,
        });
        activated = true;

        if (serviceAvailable) {
          await target.exec({
            command: `systemctl reload ${svc}`,
            sudo: spec.sudo,
          });
        }

        const digestResult = await target.exec({
          command: `sha256sum ${shlexQuote(activePath)}`,
          sudo: spec.sudo,
        });
        const remoteDigest = digestResult.stdout.trim().split(/\s+/)[0];
        if (remoteDigest !== digest) {
          throw new TerminalError(
            `Active Caddy digest ${remoteDigest} != rendered digest ${digest}`,
          );
        }

        const status: CaddyDeployStatus = {
          digest,
          remoteDigest,
          candidatePath,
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
            await target.exec({
              command: rollbackCommand,
              sudo: spec.sudo,
            });
            if (serviceAvailable) {
              const rollbackReload = await target.exec({
                command: `systemctl reload ${svc}`,
                sudo: spec.sudo,
                okExitCodes: "any",
              });
              if (rollbackReload.exitCode !== 0) {
                throw new TerminalError(
                  `Rollback reload failed: ${rollbackReload.stderr}`,
                );
              }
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
          await target.exec({
            command: `rm -f ${qCandidate}`,
            sudo: spec.sudo,
            okExitCodes: "any",
          });
        } catch {
          // Leaving a stale caddy.json.next on a host outage is harmless and
          // the next apply removes it before staging a new candidate.
        }
      }
    },
  },

  destroy: {
    handler: async ({
      ctx,
      key,
      spec,
    }): Promise<{ destroyed: boolean; restoredPrevious: boolean }> => {
      const prevent = spec.preventDestroy ?? PREVENT_DESTROY_DEFAULT;
      if (prevent) {
        throw new TerminalError(
          `destroy prevented for ${key} (public ingress config)`,
        );
      }
      const sudo = spec.sudo;
      const activePath = `${spec.configDirectory}/caddy.json`;
      const previousPath = `${spec.configDirectory}/caddy.json.previous`;
      const target = sshTarget(ctx, spec.ssh);
      const hadPrevious = await target.exec({
        command: `test -f ${shlexQuote(previousPath)}`,
        sudo,
        okExitCodes: [0, 1],
      });
      await target.exec({
        command:
          hadPrevious.exitCode === 0
            ? `mv -f ${shlexQuote(previousPath)} ${shlexQuote(activePath)}`
            : `rm -f ${shlexQuote(activePath)}`,
        sudo,
      });
      return { destroyed: true, restoredPrevious: hadPrevious.exitCode === 0 };
    },
  },

  methods: {
    render: {
      handler: async ({ ctx, spec }): Promise<CaddyRenderResult> => {
        // Journal-safety: the render/digest pipeline is pure code, but it must
        // run inside ctx.run so replays reuse journaled outputs. Without this,
        // editing the renderer (or zod types) mid-flight diverges every replay.
        return await ctx
          .run(() => {
            InventorySchema.parse(spec.inventory);
            const json = renderInventory(spec.inventory, spec.dynamicDns);
            const digest = createHash("sha256").update(json).digest("hex");
            const siteNames = (spec.inventory.sites ?? [])
              .filter(
                (site) =>
                  site.enabled &&
                  (site.public !== undefined || site.tailnet !== undefined),
              )
              .map((site) => site.name);
            return { digest, siteNames, json };
          })
          .then((result) => {
            ctx.set("config/current", result);
            ctx.set(`config/${result.digest}`, result);
            return { digest: result.digest, siteNames: result.siteNames };
          });
      },
    },
  },
});
