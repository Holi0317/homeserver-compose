import assert from "node:assert/strict";
import test from "node:test";
import type * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import {
  defineModel,
  modelErrorMessage,
  modelRoutes,
  RESOURCE_STATE_KEY,
} from "./model.ts";

const SpecSchema = z.strictObject({
  name: z.string().min(1),
  replicas: z.number().int().optional(),
});

const ApplyArgsSchema = z.strictObject({
  allowRecreate: z.boolean().default(false),
  target: z.enum(["a", "b"]).optional(),
});

type FakeObjectContext = restate.ObjectContext & {
  state: Map<string, unknown>;
};

function fakeContext(key: string): FakeObjectContext {
  const state = new Map<string, unknown>();
  let tick = 0;
  return {
    key,
    state,
    run: async <T>(fn: () => T | Promise<T>) => await fn(),
    date: {
      now: async () => Date.UTC(2026, 0, 1) + tick++ * 1000,
    },
    get: async (name: string) => state.get(name) ?? null,
    set: (name: string, value: unknown) => state.set(name, value),
    clear: (name: string) => state.delete(name),
  } as unknown as FakeObjectContext;
}

/** Inputs that the type system rejects but the runtime must reject too. */
function invalid(value: unknown): never {
  return value as never;
}

const model = defineModel({
  name: "TestModel",
  spec: SpecSchema,
  snapshotSpec: (spec) => ({ ...spec }),
  description: "model used by the defineModel tests",
  metadata: { owner: "lab" },
  options: { enableLazyState: true },
  refresh: {
    handler: async ({ ctx, key, spec }) => ({
      converged: spec.name.length > 0,
      observed: { key },
      hasRun: typeof ctx.run === "function",
    }),
  },
  apply: {
    args: ApplyArgsSchema,
    handler: async ({ key, spec, args }) => ({
      key,
      name: spec.name,
      allowRecreate: args.allowRecreate,
      target: args.target ?? null,
    }),
  },
  destroy: {
    handler: async ({ key }) => ({ destroyed: true, key }),
  },
  methods: {
    describe: {
      description: "describe the resource",
      metadata: { kind: "observation" },
      handler: async ({ spec }) => ({ name: spec.name }),
    },
  },
});

const routes = modelRoutes(model);

test("model methods receive the validated spec and the object key", async () => {
  const result = await routes.object.refresh(fakeContext("/etc/example.conf"), {
    spec: { name: "httpbin", replicas: 2 },
  });

  assert.deepEqual(result, {
    converged: true,
    observed: { key: "/etc/example.conf" },
    hasRun: true,
  });
});

test("model method input requires a strict spec envelope", async () => {
  const ctx = fakeContext("k");

  await assert.rejects(
    () => routes.object.refresh(ctx, invalid({ name: "httpbin" })),
    TerminalError,
  );
  await assert.rejects(
    () =>
      routes.object.refresh(
        ctx,
        invalid({ spec: { name: "httpbin" }, extra: true }),
      ),
    /invalid model input/,
  );
  await assert.rejects(
    () => routes.object.refresh(ctx, invalid({ spec: { name: "" } })),
    /invalid model input/,
  );
});

test("model method args are validated and default applied", async () => {
  const result = await routes.object.apply(fakeContext("k"), {
    spec: { name: "httpbin" },
  });

  assert.deepEqual(result, {
    key: "k",
    name: "httpbin",
    allowRecreate: false,
    target: null,
  });

  await assert.rejects(
    () =>
      routes.object.apply(
        fakeContext("k"),
        invalid({ spec: { name: "httpbin" }, allowRecreate: "yes" }),
      ),
    /invalid model input/,
  );
  await assert.rejects(
    () =>
      routes.object.apply(
        fakeContext("k"),
        invalid({ spec: { name: "httpbin" }, target: "c" }),
      ),
    /invalid model input/,
  );
  await assert.rejects(
    () =>
      routes.object.apply(
        fakeContext("k"),
        invalid({ spec: { name: "httpbin" }, unknown: true }),
      ),
    /invalid model input/,
  );
});

test("model methods without args receive no args", async () => {
  let received: Record<string, unknown> | undefined;
  const noArgs = defineModel({
    name: "NoArgsModel",
    spec: SpecSchema,
    snapshotSpec: (spec) => ({ ...spec }),
    refresh: {
      handler: async (input) => {
        received = input as unknown as Record<string, unknown>;
        return { converged: true, observed: { ok: true } };
      },
    },
    apply: {
      handler: async () => ({ ok: true }),
    },
  });

  await modelRoutes(noArgs).object.refresh(fakeContext("k"), {
    spec: { name: "httpbin" },
  });

  assert.ok(received);
  assert.equal("args" in received, false);
});

test("model custom methods cannot replace lifecycle handlers", () => {
  assert.throws(
    () =>
      defineModel({
        name: "InvalidModel",
        spec: SpecSchema,
        snapshotSpec: (spec) => ({ ...spec }),
        refresh: {
          handler: async () => ({ converged: true, observed: null }),
        },
        apply: { handler: async () => undefined },
        methods: { refresh: { handler: async () => undefined } },
      }),
    /Model method 'refresh' is reserved/,
  );
});

test("model object options are forwarded to restate", () => {
  assert.equal(routes.description, "model used by the defineModel tests");
  assert.deepEqual(routes.metadata, { owner: "lab" });
  assert.deepEqual(routes.options, { enableLazyState: true });
});

test("model custom methods are registered next to the lifecycle handlers", async () => {
  const result = await routes.object.describe(fakeContext("k"), {
    spec: { name: "httpbin" },
  });

  assert.deepEqual(result, { name: "httpbin" });
  assert.deepEqual(Object.keys(routes.object).sort(), [
    "apply",
    "describe",
    "destroy",
    "refresh",
    "status",
  ]);
});

test("refresh persists observation and status reads it without remote work", async () => {
  let refreshCalls = 0;
  let applyCalls = 0;
  const inspected = defineModel({
    name: "InspectedModel",
    spec: SpecSchema,
    snapshotSpec: (spec) => ({ ...spec }),
    refresh: {
      handler: async ({ spec }) => {
        refreshCalls++;
        return {
          converged: spec.replicas !== 0,
          observed: { replicas: spec.replicas ?? 1 },
        };
      },
    },
    apply: {
      handler: async () => {
        applyCalls++;
        return { changed: true };
      },
    },
  });
  const inspectedRoutes = modelRoutes(inspected);
  const ctx = fakeContext("resource-a");

  assert.equal(await inspectedRoutes.object.status(ctx), null);
  await inspectedRoutes.object.refresh(ctx, {
    spec: { name: "httpbin", replicas: 2 },
  });
  const snapshot = await inspectedRoutes.object.status(ctx);

  assert.equal(refreshCalls, 1);
  assert.equal(applyCalls, 0);
  assert.equal(snapshot?.schemaVersion, 1);
  assert.deepEqual(snapshot?.desired.spec, { name: "httpbin", replicas: 2 });
  assert.match(snapshot?.desired.specDigest ?? "", /^[a-f0-9]{64}$/);
  assert.deepEqual(snapshot?.observation?.observed, { replicas: 2 });
  assert.equal(snapshot?.observation?.converged, true);
  assert.equal(snapshot?.observation?.specDigest, snapshot?.desired.specDigest);
  assert.equal(snapshot?.lastApply, null);

  await inspectedRoutes.object.status(ctx);
  assert.equal(refreshCalls, 1);
});

test("apply records its result and a fresh post-apply observation", async () => {
  const ctx = fakeContext("resource-a");
  const result = await routes.object.apply(ctx, {
    spec: { name: "httpbin", replicas: 3 },
  });
  const snapshot = await routes.object.status(ctx);

  assert.deepEqual(result, {
    key: "resource-a",
    name: "httpbin",
    allowRecreate: false,
    target: null,
  });
  assert.equal(snapshot?.lastApply?.status, "succeeded");
  assert.deepEqual(snapshot?.lastApply?.result, result);
  assert.deepEqual(snapshot?.observation?.observed, {
    key: "resource-a",
  });
  assert.equal(snapshot?.observation?.specDigest, snapshot?.desired.specDigest);
});

test("failed apply sanitizes errors and leaves the old observation marked stale", async () => {
  const secret = "new-secret-value";
  const failing = defineModel({
    name: "FailingModel",
    spec: SpecSchema,
    snapshotSpec: (spec) => ({ replicas: spec.replicas }),
    snapshotError: (error, spec) => modelErrorMessage(error, [spec.name]),
    refresh: {
      handler: async ({ spec }) => ({
        converged: true,
        observed: { replicas: spec.replicas ?? 1 },
      }),
    },
    apply: {
      handler: async ({ spec }) => {
        throw new Error(`apply failed while handling ${spec.name}`);
      },
    },
  });
  const failingRoutes = modelRoutes(failing);
  const ctx = fakeContext("resource-a");
  await failingRoutes.object.refresh(ctx, {
    spec: { name: "old", replicas: 1 },
  });
  const before = await failingRoutes.object.status(ctx);

  await assert.rejects(
    () =>
      failingRoutes.object.apply(ctx, {
        spec: { name: secret, replicas: 2 },
      }),
    new RegExp(secret),
  );
  const after = await failingRoutes.object.status(ctx);

  assert.deepEqual(after?.desired.spec, { replicas: 2 });
  assert.equal(after?.lastApply?.status, "failed");
  assert.equal(after?.lastApply?.error?.includes(secret), false);
  assert.match(after?.lastApply?.error ?? "", /\[redacted\]/);
  assert.deepEqual(after?.observation, before?.observation);
  assert.notEqual(after?.observation?.specDigest, after?.desired.specDigest);
});

test("destroy clears only the standard live snapshot", async () => {
  const ctx = fakeContext("resource-a");
  await routes.object.refresh(ctx, { spec: { name: "httpbin" } });
  ctx.state.set("config/current", { digest: "resource-specific" });

  await routes.object.destroy(ctx, { spec: { name: "httpbin" } });

  assert.equal(await routes.object.status(ctx), null);
  assert.deepEqual(ctx.state.get("config/current"), {
    digest: "resource-specific",
  });
  assert.equal(ctx.state.has(RESOURCE_STATE_KEY), false);
});
