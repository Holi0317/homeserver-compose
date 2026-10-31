import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel } from "../../lib/model.ts";
import { shlexQuote } from "../../lib/ssh.ts";
import { sshTarget } from "../ssh.ts";
import { file } from "../file.ts";

/**
 * Systemd unit resource kind: converge a unit file and manage its service.
 * One kind covers plain .service files and quadlet-generated units
 * (ingress.network -> ingress-network.service, caddy.container ->
 * caddy.service, NAME.build -> NAME-build.service). Object key = unit file
 * path as deployed (basename under /etc).
 *
 * Port of the swamp-era @holi0317/systemd unit/quadlet apply semantics the
 * caddy chain relies on: upload (file) -> daemon-reload -> start/reload.
 */

const PREVENT_DESTROY_DEFAULT = true;

export const SystemdUnitSpecSchema = z.strictObject({
  /** Full unit file content; undefined = content managed elsewhere, act only. */
  content: z.string().optional(),
  /** Name of the SSH connection profile. */
  ssh: z.string().min(1).optional(),
  /** systemctl target; default derives from the key per generator mapping. */
  serviceUnit: z.string().optional(),
  sudo: z.boolean().optional(),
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

export interface UnitCheckResult {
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

export const systemdUnit = defineModel({
  name: "SystemdUnit",
  spec: SystemdUnitSpecSchema,

  check: {
    handler: async ({ ctx, key, spec }): Promise<UnitCheckResult> => {
      const target = sshTarget(ctx, spec.ssh);
      const existing = await target.exec({
        command: `cat ${shlexQuote(key)}`,
        sudo: spec.sudo ?? false,
        okExitCodes: "any",
        timeoutSec: 60,
      });
      const present = existing.exitCode === 0;
      const contentMatch = present && existing.stdout === spec.content;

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
      let serviceState: UnitCheckResult["observed"]["serviceState"] = null;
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
      return {
        converged: contentMatch,
        observed: { present, contentMatch, serviceState },
      };
    },
  },

  apply: {
    args: UnitApplyArgsSchema,
    handler: async ({ ctx, key, spec, args }): Promise<UnitApplyResult> => {
      const { action, force } = args;
      const target = sshTarget(ctx, spec.ssh);
      let changed = false;
      if (spec.content !== undefined) {
        const outcome = await ctx.objectClient(file, key).apply({
          spec: {
            ssh: spec.ssh,
            content: spec.content,
            sudo: spec.sudo,
          },
        });
        changed = outcome.changed;
      }
      await target.exec({
        command: "systemctl daemon-reload",
        sudo: spec.sudo ?? true,
      });
      if (action === undefined || (changed === false && !force)) {
        return { changed, action: null };
      }
      const serviceUnit = spec.serviceUnit ?? serviceUnitFor(key);
      await target.exec({
        command: `systemctl ${action} ${shlexQuote(serviceUnit)}`,
        sudo: spec.sudo ?? true,
        timeoutSec: 600,
      });
      return { changed, action };
    },
  },

  destroy: {
    handler: async ({ ctx, key, spec }): Promise<{ destroyed: boolean }> => {
      const prevent = spec.preventDestroy ?? PREVENT_DESTROY_DEFAULT;
      if (prevent) {
        throw new TerminalError(`destroy prevented for ${key}`);
      }
      const sudo = spec.sudo ?? true;
      const serviceUnit = serviceUnitFor(key);
      const target = sshTarget(ctx, spec.ssh);
      await target.exec({
        command: `systemctl disable --now ${shlexQuote(serviceUnit)}`,
        sudo,
        okExitCodes: "any",
      });
      await target.exec({
        command: `rm -f ${shlexQuote(key)}`,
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
