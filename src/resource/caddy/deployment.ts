import { createHash } from "node:crypto";
import { posix } from "node:path";
import { TerminalError, type ObjectContext } from "@restatedev/restate-sdk";
import type * as z from "zod";
import type { ModelContext } from "../../runtime/model.ts";
import { file, identifyFile, removeFile } from "../file/service.ts";
import { sshProfileRegistry } from "../ssh/profiles.ts";
import { sshTarget, type SshTarget } from "../ssh/service.ts";
import { renderInventory } from "./render.ts";
import type { ConfigGlobalArgumentsSchema, Inventory } from "./schema.ts";

export type BaseSpec = Pick<
  z.output<typeof ConfigGlobalArgumentsSchema>,
  "configDirectory" | "caddyImage" | "serviceName" | "dynamicDns"
> & { ssh?: string };

export interface BoundBase extends BaseSpec {
  ssh: string;
  fingerprint: string;
}

export type Exec = SshTarget["exec"];

export async function resolveBase(
  ctx: ModelContext,
  spec: BaseSpec,
): Promise<BoundBase> {
  return await ctx.run("resolve-ingress-target", () => {
    const ssh = spec.ssh ?? sshProfileRegistry.defaultName();
    return {
      ...spec,
      ssh,
      configDirectory: posix.resolve(spec.configDirectory),
      fingerprint: sshProfileRegistry.resolve(ssh).hostKeyFingerprint,
    };
  });
}

export function ingressExec(ctx: ObjectContext, base: BoundBase): Exec {
  const target = sshTarget(ctx, base.ssh);
  return (input) =>
    target.exec({ ...input, expectedHostKeyFingerprint: base.fingerprint });
}

export function paths(base: BoundBase) {
  const active = posix.join(base.configDirectory, "caddy.json");
  return { active, candidate: `${active}.next`, backup: `${active}.previous` };
}

export interface Artifact {
  path: string;
  identity: string;
  digest: string;
}

/** Linux ctime changes on rename; verify the same inode and bytes after moving it. */
export function sameMovedFile(live: Artifact | null, source: Artifact) {
  return (
    live !== null &&
    live.digest === source.digest &&
    live.identity.slice(0, live.identity.lastIndexOf(":")) ===
      source.identity.slice(0, source.identity.lastIndexOf(":"))
  );
}

export async function inspectConfig(
  ctx: ObjectContext,
  base: BoundBase,
  path: string,
): Promise<Artifact | null> {
  const identity = await identifyFile(ctx, path, base);
  if (identity === null) return null;
  const result = await ingressExec(
    ctx,
    base,
  )({ command: ["sha256sum", "--", path] });
  const digest = result.stdout.trim().split(/\s+/, 1)[0];
  if (
    !/^[a-f0-9]{64}$/.test(digest) ||
    (await identifyFile(ctx, path, base)) !== identity
  ) {
    throw new TerminalError(
      "Could not verify the Caddy configuration file identity",
    );
  }
  return { path, identity, digest };
}

export async function caddyRunning(
  exec: Exec,
  base: BoundBase,
): Promise<boolean> {
  const result = await exec({
    command: [
      "systemctl",
      "show",
      "--property=LoadState,ActiveState",
      "--",
      base.serviceName,
    ],
    okExitCodes: [0, 1],
  });
  const values = new URLSearchParams(
    result.stdout.trim().replaceAll("\n", "&"),
  );
  const load = values.get("LoadState");
  const active = values.get("ActiveState");
  if (load === "loaded" && active === "active") return true;
  if (
    (load === "not-found" || load === "loaded") &&
    (active === "inactive" || active === "failed")
  )
    return false;
  throw new TerminalError(`Could not verify the state of ${base.serviceName}`);
}

interface Candidate {
  json: string;
  digest: string;
}

export function renderCandidate(
  base: BoundBase,
  inventory: Inventory,
): Candidate {
  const json = renderInventory(inventory, base.dynamicDns);
  return { json, digest: createHash("sha256").update(json).digest("hex") };
}

export async function withCandidate<T>(
  ctx: ObjectContext,
  base: BoundBase,
  candidate: Candidate,
  activate: (file: Artifact) => Promise<T>,
): Promise<T> {
  const exec = ingressExec(ctx, base);
  const { candidate: path } = paths(base);
  await exec({
    command: [
      "install",
      "-d",
      "-o",
      "0",
      "-g",
      "1000",
      "-m",
      "0750",
      "--",
      base.configDirectory,
    ],
  });
  const staged = await ctx.objectClient(file, path).apply({
    spec: {
      ssh: base.ssh,
      expectedHostKeyFingerprint: base.fingerprint,
      content: candidate.json,
      owner: "0",
      group: "0",
      mode: "0644",
    },
  });
  const cleanup = async () => {
    const cleaned = await removeFile(ctx, path, base.fingerprint, {
      ssh: base.ssh,
      identity: staged.identity,
    });
    if (cleaned.outcome === "blocked")
      throw new TerminalError(
        "Could not verify or clean up the staged Caddy candidate",
      );
  };
  let outcome: T;
  try {
    const result = await exec({
      command: [
        "podman",
        "run",
        "--rm",
        "--volume",
        `${path}:/etc/caddy/caddy.json:ro,Z`,
        "--secret",
        "cloudflare-api-token,type=env,target=CLOUDFLARE_API_TOKEN",
        base.caddyImage,
        "caddy",
        "validate",
        "--config",
        "/etc/caddy/caddy.json",
      ],
      timeoutSec: 300,
      okExitCodes: "any",
    });
    if (result.exitCode !== 0)
      throw new TerminalError(
        "Remote host rejected the Caddy candidate during validation",
      );
    outcome = await activate({
      path,
      digest: candidate.digest,
      identity: staged.identity,
    });
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Caddy candidate apply and cleanup failed",
        { cause: cleanupError },
      );
    }
    throw error;
  }
  await cleanup();
  return outcome;
}

export async function activateConfig(
  ctx: ObjectContext,
  base: BoundBase,
  candidate: Artifact,
  before: Artifact | null,
  running: boolean,
) {
  const exec = ingressExec(ctx, base);
  const { active, backup } = paths(base);
  const live = await inspectConfig(ctx, base, active);
  if (live?.identity !== before?.identity || live?.digest !== before?.digest) {
    throw new TerminalError(
      "Active Caddy configuration changed while staging a candidate",
    );
  }
  if (before) {
    await identifyFile(ctx, backup, base);
    await exec({
      command: ["cp", "--remove-destination", "--", active, backup],
    });
  }
  await exec({ command: ["mv", "-f", "--", candidate.path, active] });
  if (running)
    await exec({ command: ["systemctl", "reload", "--", base.serviceName] });
  const verified = await inspectConfig(ctx, base, active);
  if (!verified || !sameMovedFile(verified, candidate)) {
    throw new TerminalError(
      "Active Caddy configuration does not match the validated candidate",
    );
  }
  return verified;
}
