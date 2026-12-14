import { createHash } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelErrorMessage } from "../../lib/model.ts";
import { shlexQuote } from "../../lib/ssh.ts";
import { sshTarget, type SshTarget } from "../ssh.ts";
import { file } from "../file.ts";

/**
 * Systemd unit resource kind: converge a unit file and manage its service.
 * One kind covers plain .service files and quadlet-generated units
 * (ingress.network -> ingress-network.service, caddy.container ->
 * caddy.service, NAME.build -> NAME-build.service). Object key = deployed
 * unit name, or an absolute unit path for a file outside the standard system
 * directories.
 *
 * Port of the swamp-era @holi0317/systemd unit/quadlet apply semantics the
 * app chains rely on: upload -> daemon-reload -> enablement -> desired state,
 * plus explicit start/restart/reload process actions.
 */

const PREVENT_DESTROY_DEFAULT = true;
const UNIT_NAME_RE = /^[A-Za-z0-9:._\\-]+(?:@[A-Za-z0-9:._\\-]*)?$/;
const QUADLET_EXTENSIONS: Record<string, true> = {
  container: true,
  network: true,
  volume: true,
  pod: true,
  kube: true,
  image: true,
  build: true,
};

export const SystemdUnitSpecSchema = z.strictObject({
  /** Full unit content, optionally containing {{secret:name}} placeholders. */
  content: z.string().optional(),
  /** 1Password references keyed by secret placeholder name. */
  secretReferences: z.record(z.string().min(1), z.string().min(1)).optional(),
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  /** systemctl target; default derives from the key per generator mapping. */
  serviceUnit: z.string().optional(),
  sudo: z.boolean().optional(),
  /** Desired systemd enablement; undefined leaves enablement unmanaged. */
  enabled: z.boolean().optional(),
  /** Desired process state; undefined leaves active state unmanaged. */
  state: z.enum(["running", "stopped"]).optional(),
  /** Terraform-style guard honored by destroy; kind default = protected. */
  preventDestroy: z.boolean().optional(),
});

export type SystemdUnitSpec = z.input<typeof SystemdUnitSpecSchema>;
const UnitActionSchema = z.enum(["start", "restart", "reload"]);
const UnitApplyArgsSchema = z.strictObject({
  action: UnitActionSchema.optional(),
  force: z.boolean().optional(),
});

export interface UnitProcess {
  action?: z.infer<typeof UnitActionSchema>;
  force?: boolean;
}

export interface UnitRefreshResult {
  converged: boolean;
  observed: {
    /** Unit file exists on the host and byte-matches spec content. */
    present: boolean;
    contentMatch: boolean;
    /** systemctl show of the generated service (null when not found). */
    serviceState: {
      load: string | null;
      active: string | null;
      enabled: string | null;
    } | null;
  };
}

export interface UnitApplyResult {
  changed: boolean;
  action: "start" | "restart" | "reload" | null;
}

export interface SystemdUnitResource {
  key: string;
  spec: SystemdUnitSpec;
}

function isQuadlet(unitPath: string): boolean {
  const name = unitPath.split("/").pop() ?? unitPath;
  const dot = name.lastIndexOf(".");
  const extension = dot === -1 ? "" : name.slice(dot + 1);
  return QUADLET_EXTENSIONS[extension] === true;
}

/** Resolve a unit key to its system-mode source path on the remote host. */
export function unitFilePath(unitPath: string): string {
  if (unitPath.startsWith("/")) return unitPath;
  const directory = isQuadlet(unitPath)
    ? "/etc/containers/systemd"
    : "/etc/systemd/system";
  return `${directory}/${unitPath}`;
}

/**
 * Quadlet/systemd generated service mapping (proven live against athena):
 * NAME.network/.build -> NAME-network.service; NAME.container -> NAME.service;
 * plain NAME.service stays itself.
 */
export function serviceUnitFor(unitPath: string): string {
  const name = unitPath.split("/").pop() ?? unitPath;
  const dot = name.lastIndexOf(".");
  const stem = name.slice(0, dot).replaceAll(".", "-");
  const ext = name.slice(dot + 1);
  if (ext === "service" || name === stem) {
    return name.endsWith(".service") ? name : `${name}.service`;
  }
  if (ext === "container" || ext === "image") return `${stem}.service`;
  return `${stem}-${ext}.service`;
}

/** Read the [Install] WantedBy targets used by Quadlet enablement links. */
function wantedByTargets(content: string): string[] {
  const targets: string[] = [];
  let inInstall = false;
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inInstall = trimmed === "[Install]";
      continue;
    }
    if (inInstall && trimmed.toLowerCase().startsWith("wantedby=")) {
      targets.push(...trimmed.slice("wantedby=".length).trim().split(/\s+/));
    }
  }
  const result = targets.filter(Boolean);
  const wantedBy = result.length > 0 ? result : ["default.target"];
  for (const target of wantedBy) {
    if (target.length > 255 || !UNIT_NAME_RE.test(target)) {
      throw new TerminalError(`invalid WantedBy target '${target}'`);
    }
  }
  return wantedBy;
}

async function setEnablement(
  target: SshTarget,
  key: string,
  serviceUnit: string,
  spec: SystemdUnitSpec,
  enabled: boolean,
): Promise<void> {
  const sudo = spec.sudo ?? true;
  if (!isQuadlet(key)) {
    await target.exec({
      command: `systemctl ${enabled ? "enable" : "disable"} ${shlexQuote(serviceUnit)}`,
      sudo,
      timeoutSec: 60,
    });
    return;
  }

  const targets =
    spec.content === undefined
      ? ["default.target"]
      : wantedByTargets(spec.content);
  const commands = targets.map((wantedBy) => {
    const wantsDirectory = `/etc/systemd/system/${wantedBy}.wants`;
    const link = `${wantsDirectory}/${serviceUnit}`;
    if (!enabled) return `rm -f ${shlexQuote(link)}`;
    return [
      `install -d -m 0755 ${shlexQuote(wantsDirectory)}`,
      `ln -sfn ${shlexQuote(`/run/systemd/generator/${serviceUnit}`)} ${shlexQuote(link)}`,
    ].join(" && ");
  });
  await target.exec({
    command: commands.join(" && "),
    sudo,
    timeoutSec: 60,
  });
}

export const systemdUnit = defineModel({
  name: "SystemdUnit",
  spec: SystemdUnitSpecSchema,
  snapshotSpec: (spec) => {
    const { content, ...safeSpec } = spec;
    return {
      ...safeSpec,
      contentDigest:
        content === undefined
          ? null
          : createHash("sha256").update(content).digest("hex"),
    };
  },
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.content]),

  refresh: {
    handler: async ({ ctx, key, spec }): Promise<UnitRefreshResult> => {
      const target = sshTarget(ctx, spec.ssh);
      let present: boolean;
      let contentMatch: boolean;
      if (spec.content !== undefined && spec.secretReferences !== undefined) {
        const observed = await ctx
          .objectClient(file, unitFilePath(key))
          .refresh({
            spec: {
              ssh: spec.ssh,
              content: spec.content,
              secretReferences: spec.secretReferences,
              sudo: spec.sudo,
            },
          });
        present = observed.observed.digest !== null;
        contentMatch = observed.converged;
      } else {
        const existing = await target.exec({
          command: `cat ${shlexQuote(unitFilePath(key))}`,
          sudo: spec.sudo ?? false,
          okExitCodes: "any",
          timeoutSec: 60,
        });
        present = existing.exitCode === 0;
        contentMatch = present && existing.stdout === spec.content;
      }

      const serviceUnit = spec.serviceUnit ?? serviceUnitFor(key);
      const show = await target.exec({
        command: [
          `systemctl show ${shlexQuote(serviceUnit)}`,
          "--property=LoadState,ActiveState,UnitFileState",
        ].join(" "),
        sudo: spec.sudo ?? false,
        okExitCodes: "any",
        timeoutSec: 60,
      });
      let serviceState: UnitRefreshResult["observed"]["serviceState"] = null;
      if (show.exitCode === 0) {
        const props: Record<string, string> = {};
        for (const line of show.stdout.split("\n")) {
          const eq = line.indexOf("=");
          if (eq > 0) props[line.slice(0, eq)] = line.slice(eq + 1);
        }
        const load = props.LoadState ?? null;
        serviceState = {
          load: load === "not-found" ? null : load,
          active: load === "not-found" ? null : (props.ActiveState ?? null),
          enabled: load === "not-found" ? null : (props.UnitFileState ?? null),
        };
      }
      let enablementMatch = true;
      if (spec.enabled !== undefined) {
        if (isQuadlet(key)) {
          const targets =
            spec.content === undefined
              ? ["default.target"]
              : wantedByTargets(spec.content);
          const command = targets
            .map((wantedBy) => {
              const link = `/etc/systemd/system/${wantedBy}.wants/${serviceUnit}`;
              return `test ${spec.enabled ? "-L" : "! -e"} ${shlexQuote(link)}`;
            })
            .join(" && ");
          const links = await target.exec({
            command,
            sudo: spec.sudo ?? false,
            okExitCodes: "any",
            timeoutSec: 60,
          });
          enablementMatch = links.exitCode === 0;
        } else {
          const enabled =
            serviceState?.enabled === "enabled" ||
            serviceState?.enabled === "enabled-runtime";
          enablementMatch = enabled === spec.enabled;
        }
      }
      const active = serviceState?.active === "active";
      const converged =
        (spec.content === undefined || contentMatch) &&
        enablementMatch &&
        (spec.state === undefined || active === (spec.state === "running"));
      return {
        converged,
        observed: { present, contentMatch, serviceState },
      };
    },
  },

  apply: {
    args: UnitApplyArgsSchema,
    handler: async ({ ctx, key, spec, args }): Promise<UnitApplyResult> => {
      const { action, force } = args;
      const target = sshTarget(ctx, spec.ssh);
      const unitPath = unitFilePath(key);
      const serviceUnit = spec.serviceUnit ?? serviceUnitFor(key);
      let changed = false;
      if (spec.content !== undefined) {
        if (isQuadlet(key) && spec.enabled !== undefined) {
          // Validate link targets before changing the remote unit file.
          wantedByTargets(spec.content);
        }
        const directory = unitPath.slice(0, unitPath.lastIndexOf("/"));
        await target.exec({
          command: `install -d -m 0755 ${shlexQuote(directory)}`,
          sudo: spec.sudo ?? true,
          timeoutSec: 60,
        });
        const outcome = await ctx.objectClient(file, unitPath).apply({
          spec: {
            ssh: spec.ssh,
            content: spec.content,
            secretReferences: spec.secretReferences,
            sudo: spec.sudo,
          },
        });
        changed = outcome.changed;
      }
      await target.exec({
        command: "systemctl daemon-reload",
        sudo: spec.sudo ?? true,
      });
      if (spec.enabled !== undefined) {
        await setEnablement(target, key, serviceUnit, spec, spec.enabled);
      }
      const stateAction =
        spec.state === undefined
          ? undefined
          : spec.state === "running"
            ? "start"
            : "stop";
      if (stateAction !== undefined) {
        await target.exec({
          command: `systemctl ${stateAction} ${shlexQuote(serviceUnit)}`,
          sudo: spec.sudo ?? true,
          timeoutSec: 600,
        });
      }
      let executedAction: UnitApplyResult["action"] = null;
      if (action !== undefined && (changed || force)) {
        if (action !== stateAction) {
          await target.exec({
            command: `systemctl ${action} ${shlexQuote(serviceUnit)}`,
            sudo: spec.sudo ?? true,
            timeoutSec: 600,
          });
        }
        executedAction = action;
      }
      return { changed, action: executedAction };
    },
  },

  destroy: {
    handler: async ({ ctx, key, spec }): Promise<{ destroyed: boolean }> => {
      const prevent = spec.preventDestroy ?? PREVENT_DESTROY_DEFAULT;
      if (prevent) {
        throw new TerminalError(`destroy prevented for ${key}`);
      }
      const sudo = spec.sudo ?? true;
      const serviceUnit = spec.serviceUnit ?? serviceUnitFor(key);
      const target = sshTarget(ctx, spec.ssh);
      await target.exec({
        command: `systemctl disable --now ${shlexQuote(serviceUnit)}`,
        sudo,
        okExitCodes: "any",
      });
      if (isQuadlet(key)) {
        await setEnablement(target, key, serviceUnit, spec, false);
      }
      await target.exec({
        command: `rm -f ${shlexQuote(unitFilePath(key))}`,
        sudo,
      });
      await target.exec({
        command: "systemctl daemon-reload",
        sudo,
      });
      return { destroyed: true };
    },
  },
});
