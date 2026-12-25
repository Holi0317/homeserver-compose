import { createHash } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel } from "../../runtime/model.ts";
import { sshTarget } from "../ssh/service.ts";
import { file } from "../file/service.ts";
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
      const svc = spec.serviceName;
      const activePath = `${spec.configDirectory}/caddy.json`;
      const target = sshTarget(ctx, spec.ssh);
      const remote = await target.exec({
        command: ["sha256sum", activePath],
        okExitCodes: "any",
      });
      const state = await target.exec({
        command: ["systemctl", "show", svc, "--property=LoadState", "--value"],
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
      const svc = spec.serviceName;
      const target = sshTarget(ctx, spec.ssh);

      const loadState = await target.exec({
        command: ["systemctl", "show", svc, "--property=LoadState", "--value"],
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
          command: [
            "install",
            "-d",
            "-o",
            "0",
            "-g",
            "1000",
            "-m",
            "0750",
            configDir,
          ],
        });
        await ctx.objectClient(file, candidatePath).apply({
          spec: {
            ssh: spec.ssh,
            content: json,
            mode: "0644",
            owner: "0",
            group: "0",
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
          ],
          timeoutSec: 300,
          okExitCodes: "any",
        });
        if (validate.exitCode !== 0) {
          throw new TerminalError(
            `Remote host rejected the Caddy candidate:\n${validate.stderr}`,
          );
        }

        const previousState = await target.exec({
          command: ["test", "-f", activePath],
          okExitCodes: [0, 1],
        });
        hadPrevious = previousState.exitCode === 0;
        await target.exec({
          command: hadPrevious
            ? ["cp", "-f", activePath, previousPath]
            : ["rm", "-f", previousPath],
        });

        await target.exec({
          command: ["mv", "-f", candidatePath, activePath],
        });
        activated = true;

        if (serviceAvailable) {
          await target.exec({
            command: ["systemctl", "reload", svc],
          });
        }

        const digestResult = await target.exec({
          command: ["sha256sum", activePath],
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
            ? ["mv", "-f", previousPath, activePath]
            : ["rm", "-f", activePath];
          try {
            await target.exec({
              command: rollbackCommand,
            });
            if (serviceAvailable) {
              const rollbackReload = await target.exec({
                command: ["systemctl", "reload", svc],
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
            command: ["rm", "-f", candidatePath],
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
      const activePath = `${spec.configDirectory}/caddy.json`;
      const previousPath = `${spec.configDirectory}/caddy.json.previous`;
      const target = sshTarget(ctx, spec.ssh);
      const hadPrevious = await target.exec({
        command: ["test", "-f", previousPath],
        okExitCodes: [0, 1],
      });
      await target.exec({
        command:
          hadPrevious.exitCode === 0
            ? ["mv", "-f", previousPath, activePath]
            : ["rm", "-f", activePath],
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
