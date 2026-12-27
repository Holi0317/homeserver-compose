import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createServer as http2Server } from "node:http2";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as restate from "@restatedev/restate-sdk";
import { it } from "vitest";
import * as z from "zod";
import { runLabCli } from "../cli/index.ts";
import { queryRows, sqlLiteral } from "../cli/restate.ts";
import { defineModel } from "./model.ts";
import {
  defineWorkflow,
  workflowOwner,
  workflowDispatch,
  type WorkflowOwnerStatus,
} from "./workflow.ts";

interface Selection {
  keys: string[];
  fail?: boolean;
  drift?: boolean;
  target?: string;
}

it("runs versioned cleanup against disposable files on real Restate", async ({
  expect,
}) => {
  const root = await mkdtemp(join(tmpdir(), "lab-workflow-"));
  const identity = async (key: string) => {
    try {
      const { ino, birthtimeNs } = await stat(join(root, key), {
        bigint: true,
      });
      return `${ino}:${birthtimeNs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  let loseRemovalConfirmation = true;
  const unlinkReached = Promise.withResolvers<void>();
  const fixture = defineModel({
    name: "DisposableFile",
    spec: z.strictObject({
      protected: z.boolean(),
      drift: z.boolean(),
      target: z.string(),
    }),
    snapshotSpec: () => ({}),
    refresh: {
      handler: async ({ ctx, key, spec }) => ({
        converged: !spec.drift,
        observed: await ctx.run("stat", () => identity(key)),
      }),
    },
    apply: {
      handler: ({ ctx, key, createOnly }) =>
        ctx.run("create-file", async () => {
          const before = await identity(key);
          if (createOnly && before !== null)
            throw new restate.TerminalError("retained file still exists");
          if (before !== null) return { id: before, created: false };
          await writeFile(join(root, key), key, { flag: "wx" });
          return { id: (await identity(key))!, created: true };
        }),
    },
    ownership: {
      target: (spec) => spec.target,
      checkHandoffAbsent: async (ctx) =>
        (await ctx.run("check-handoff", () => identity(ctx.key))) === null,
      protect: (spec) => spec.protected,
      destroySpec: z.string(),
      bind: ({ applied, refreshed, previous }) =>
        applied.id === refreshed.observed &&
        (applied.created ||
          (previous.kind === "owned" && applied.id === previous.destroySpec))
          ? { kind: "owned", destroySpec: applied.id }
          : { kind: "unknown" },
      check: async ({ ctx, key, destroySpec }) => {
        if ((await ctx.run("check-file", () => identity(key))) !== destroySpec)
          throw new restate.TerminalError("identity changed");
      },
      destroy: async ({ ctx, key, spec }) => {
        const result = await ctx.run("unlink-file", async () => {
          const live = await identity(key);
          if (live === null) return { outcome: "alreadyAbsent" as const };
          if (live !== spec)
            return { outcome: "blocked" as const, reason: "identity changed" };
          await unlink(join(root, key));
          if (key === "b" && loseRemovalConfirmation) {
            loseRemovalConfirmation = false;
            throw new restate.TerminalError("lost removal confirmation");
          }
          if ((await identity(key)) !== null)
            throw new Error("file survived unlink");
          return { outcome: "removed" as const };
        });
        if (key === "interrupted" && result.outcome === "removed") {
          unlinkReached.resolve();
          await ctx.sleep(60_000, "hold-before-retirement-receipt");
        }
        return result;
      },
    },
  });
  const applySelection = (name: string, adoptFrom?: string[]) =>
    defineWorkflow({
      name,
      adoptFrom,
      run: async (scope, input: Selection) => {
        await restate.RestatePromise.all(
          input.keys.map((key) =>
            scope.apply(fixture, key, {
              spec: {
                protected: key === "protected",
                drift: input.drift ?? false,
                target: input.target ?? "disposable-temp-directory",
              },
            }),
          ),
        );
        if (input.fail)
          throw new restate.TerminalError("intentional fixture failure");
        return { selected: input.keys.length };
      },
    });
  const child = applySelection("DisposableChild");
  const parent = applySelection("DisposableParent");
  const destination = applySelection("DisposableDestination", [
    "DisposableParent",
    "DisposableChild",
  ]);
  const orchestrator = restate.workflow({
    name: "DisposableOrchestrator",
    handlers: {
      run: async (ctx: restate.WorkflowContext) => {
        await ctx
          .workflowClient(child, `${ctx.key}-child`)
          .run({ keys: ["child"] });
        await ctx
          .workflowClient(parent, `${ctx.key}-parent`)
          .run({ keys: ["a", "b", "a"] });
        return {};
      },
    },
  });
  const endpoint = http2Server(
    restate.createEndpointHandler({
      services: [
        workflowOwner,
        workflowDispatch,
        fixture,
        parent,
        child,
        destination,
        orchestrator,
      ],
    }),
  );
  const reservations = Array.from({ length: 3 }, () => createServer());
  let server: ReturnType<typeof spawn> | undefined;
  let output = "";
  try {
    for (const listener of [endpoint, ...reservations]) {
      listener.listen(0, "127.0.0.1");
      await once(listener, "listening");
    }
    const workerPort = (endpoint.address() as AddressInfo).port;
    const [admin, ingress, cluster] = reservations.map(
      (listener) => (listener.address() as AddressInfo).port,
    );
    await Promise.all(
      reservations.map(
        (listener) =>
          new Promise<void>((resolve) => listener.close(() => resolve())),
      ),
    );
    const binary = fileURLToPath(
      new URL("../../node_modules/.bin/restate-server", import.meta.url),
    );
    server = spawn(
      binary,
      [
        "--no-logo",
        "--listen-mode",
        "tcp",
        "--base-dir",
        join(root, "restated"),
        "--bind-address",
        `127.0.0.1:${cluster}`,
      ],
      {
        env: {
          ...process.env,
          RESTATE_ADMIN__BIND_ADDRESS: `127.0.0.1:${admin}`,
          RESTATE_INGRESS__BIND_ADDRESS: `127.0.0.1:${ingress}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    server.stdout?.on("data", (data: Buffer) => {
      output += data.toString();
    });
    server.stderr?.on("data", (data: Buffer) => {
      output += data.toString();
    });
    server.on("error", (error) => {
      output += String(error);
    });
    const adminUrl = `http://127.0.0.1:${admin}`;
    const request = async (port: number, path: string, input: unknown) =>
      fetch(`http://127.0.0.1:${port}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(4000),
      });
    for (let attempt = 0; ; attempt++) {
      const ready = await fetch(`${adminUrl}/health`, {
        signal: AbortSignal.timeout(1000),
      }).catch(() => null);
      if (ready?.ok) break;
      if (attempt === 40 || server.exitCode !== null)
        throw new Error(`Restate did not start:\n${output}`);
      await delay(50);
    }
    const registered = await request(admin, "deployments", {
      uri: `http://127.0.0.1:${workerPort}/`,
    });
    if (!registered.ok)
      throw new Error(
        `fixture registration failed: ${await registered.text()}\n${output}`,
      );
    async function call<T>(path: string, input: unknown = {}): Promise<T> {
      const response = await request(ingress, path, input);
      if (!response.ok) throw new Error(`${path}: ${await response.text()}`);
      return (await response.json()) as T;
    }
    async function cli(...args: string[]) {
      let stdout = "";
      let stderr = "";
      const code = await runLabCli(args, {
        env: {
          LAB_ADMIN_URL: adminUrl,
          LAB_INGRESS_URL: `http://127.0.0.1:${ingress}`,
        },
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      });
      if (code !== 0) throw new Error(stderr);
      return stdout ? (JSON.parse(stdout) as unknown) : null;
    }
    const owner = "WorkflowOwner/DisposableParent";
    const status = () => call<WorkflowOwnerStatus>(`${owner}/status`);
    const run = (id: string, input: Selection) =>
      call(`DisposableParent/${id}/run`, input);
    await call("DisposableOrchestrator/first/run");
    expect((await status()).active.map(({ key }) => key)).toEqual(["a", "b"]);
    await run("second", { keys: ["a"] });
    const missing = await status();
    expect(missing.pending.map(({ key }) => key)).toEqual(["b"]);
    expect(await identity("b")).not.toBeNull();
    await run("restore", { keys: ["a", "b", "protected"] });
    expect((await status()).pending).toEqual([]);
    await expect(
      call(`${owner}/prune`, { generation: missing.generation }),
    ).rejects.toThrow(/stale workflow generation/);
    expect(await identity("b")).not.toBeNull();
    await expect(run("failed", { keys: ["new"], fail: true })).rejects.toThrow(
      /intentional fixture failure/,
    );
    const failed = await status();
    expect(failed.provisional).toContainEqual({
      model: "DisposableFile",
      key: "new",
    });
    await expect(
      call(`${owner}/prune`, { generation: failed.generation }),
    ).rejects.toThrow(/incomplete workflow run/);
    await run("drift", { keys: ["a"], drift: true });
    expect((await status()).incompleteRun).toBe("drift");
    await run("final", { keys: ["a", "protected"] });
    const before = await status();
    expect(before.pending.map(({ key }) => key)).toEqual(["new", "b"]);
    const stopped = await call<
      WorkflowOwnerStatus & { completed: Array<{ key: string }> }
    >(`${owner}/prune`, { generation: before.generation });
    expect(stopped.completed.map(({ key }) => key)).toEqual(["new"]);
    expect(stopped).toMatchObject({
      pending: [{ key: "b" }],
      stopped: { reason: expect.stringContaining("lost removal confirmation") },
    });
    expect(await identity("new")).toBeNull();
    expect(await identity("b")).toBeNull();
    const cleaned = await call<WorkflowOwnerStatus>(`${owner}/prune`, {
      generation: stopped.generation,
    });
    expect(cleaned).toMatchObject({
      completed: [{ key: "b", outcome: "alreadyAbsent" }],
      pending: [],
    });
    await expect(
      call(`${owner}/prune`, { generation: cleaned.generation }),
    ).resolves.toMatchObject({ completed: [] });
    await expect(
      call(`${owner}/destroy`, {
        generation: cleaned.generation,
        confirm: "DisposableParent",
      }),
    ).resolves.toMatchObject({ stopped: { reason: "resource is protected" } });
    expect(await identity("a")).not.toBeNull();
    expect(await identity("protected")).not.toBeNull();
    expect(await identity("child")).not.toBeNull();
    const handoff = {
      model: "DisposableFile",
      key: "a",
      reason: "Retain for manual cleanup",
    };
    await expect(
      call(`${owner}/forget`, {
        ...handoff,
        key: "protected",
        generation: cleaned.generation,
      }),
    ).resolves.toMatchObject({ handoffResult: { outcome: "blocked" } });
    const retained = await identity("a");
    await expect(
      call(`${owner}/forget`, { ...handoff, generation: cleaned.generation }),
    ).resolves.toMatchObject({
      active: [{ key: "protected" }],
      handoffResult: { outcome: "forgotten" },
    });
    expect(await identity("a")).toBe(retained);
    await expect(
      call(`${owner}/forget`, { ...handoff, generation: cleaned.generation }),
    ).rejects.toThrow(/stale workflow generation/);
    await expect(run("retained", { keys: ["a"] })).rejects.toThrow(
      /handed off/,
    );
    expect(await identity("a")).toBe(retained);
    await unlink(join(root, "a"));
    await run("absent", { keys: ["a", "protected"] });
    expect(await identity("a")).not.toBeNull();
    await run("leave-pending", { keys: ["protected"] });
    const source = await status();
    const destinationOwner = "WorkflowOwner/DisposableDestination";
    const adopt = (id: string, input: Selection) =>
      call(`DisposableDestination/${id}/run`, input);
    await expect(
      adopt("wrong-target", { keys: ["a"], target: "wrong" }),
    ).rejects.toThrow(/recorded target/);
    expect(await status()).toEqual(source);
    const identities = [await identity("a"), await identity("child")];
    await expect(
      adopt("transfer", { keys: ["a", "child"], fail: true }),
    ).rejects.toThrow(/intentional fixture failure/);
    expect(await status()).toMatchObject({
      active: [{ key: "protected" }],
      pending: [],
    });
    await expect(
      call(`${owner}/prune`, { generation: source.generation }),
    ).rejects.toThrow(/stale workflow generation/);
    expect([await identity("a"), await identity("child")]).toEqual(identities);
    const interrupted = await call<WorkflowOwnerStatus>(
      `${destinationOwner}/status`,
    );
    await expect(
      call(`${destinationOwner}/prune`, { generation: interrupted.generation }),
    ).rejects.toThrow(/incomplete workflow run/);
    await adopt("resume", { keys: ["a", "child"] });
    const newOwner = await call<WorkflowOwnerStatus>(
      `${destinationOwner}/status`,
    );
    expect(newOwner.active.map(({ key }) => key)).toEqual(["a", "child"]);
    expect(
      (
        await call<WorkflowOwnerStatus>("WorkflowOwner/DisposableChild/status")
      ).active.map(({ key }) => key),
    ).toEqual([]);
    const childStatus = await call<WorkflowOwnerStatus>(
      "WorkflowOwner/DisposableChild/status",
    );
    await call("WorkflowOwner/DisposableChild/destroy", {
      generation: childStatus.generation,
      confirm: "DisposableChild",
    });
    expect(await identity("child")).not.toBeNull();
    await call(`${destinationOwner}/destroy`, {
      generation: newOwner.generation,
      confirm: "DisposableDestination",
    });
    expect(await identity("child")).toBeNull();

    await run("add-interruptible", { keys: ["protected", "interrupted"] });
    await run("drop-interruptible", { keys: ["protected"] });
    const ready = await status();
    expect(await cli("workflow", "status", "DisposableParent")).toEqual(ready);
    const dispatched = await call<{ invocationId: string }>(
      `${owner}/prune/send`,
      { generation: ready.generation },
    );
    await Promise.race([
      unlinkReached.promise,
      delay(4000).then(() => {
        throw new Error("did not reach the cleanup interruption point");
      }),
    ]);
    expect(await identity("interrupted")).toBeNull();
    expect(await status()).toMatchObject({
      retiring: "prune",
      pending: [{ key: "interrupted" }],
    });
    await cli("kill", dispatched.invocationId);
    const modelInvocations = await queryRows(
      fetch,
      adminUrl,
      `SELECT id, status FROM sys_invocation WHERE target = 'DisposableFile/interrupted/destroyManaged'`,
    );
    for (const row of modelInvocations as Array<{
      id: string;
      status: string;
    }>) {
      if (row.status !== "completed") await cli("kill", row.id);
    }
    expect(
      await cli(
        "workflow",
        "prune",
        "DisposableParent",
        "--generation",
        String(ready.generation),
      ),
    ).toMatchObject({
      completed: [{ key: "interrupted", outcome: "alreadyAbsent" }],
      pending: [],
    });
    expect(
      await queryRows(
        fetch,
        adminUrl,
        `SELECT id FROM sys_journal WHERE id = ${sqlLiteral(dispatched.invocationId)} LIMIT 1`,
      ),
    ).toEqual([{ id: dispatched.invocationId }]);
    expect(await identity("interrupted")).toBeNull();
  } finally {
    if (server?.pid && server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill("SIGTERM");
      await exited;
    }
    endpoint.close();
    for (const listener of reservations)
      if (listener.listening) listener.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
