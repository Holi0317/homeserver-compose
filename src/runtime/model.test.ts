import { it } from "vitest";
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

it("model methods receive the validated spec and the object key", async ({
  expect,
}) => {
  const result = await routes.object.refresh(fakeContext("/etc/example.conf"), {
    spec: { name: "httpbin", replicas: 2 },
  });

  expect(result).toEqual({
    converged: true,
    observed: { key: "/etc/example.conf" },
    hasRun: true,
  });
});

it("model method input requires a strict spec envelope", async ({ expect }) => {
  const ctx = fakeContext("k");

  await expect(() =>
    routes.object.refresh(ctx, invalid({ name: "httpbin" })),
  ).rejects.toThrow(TerminalError);
  await expect(() =>
    routes.object.refresh(
      ctx,
      invalid({ spec: { name: "httpbin" }, extra: true }),
    ),
  ).rejects.toThrow(/invalid model input/);
  await expect(() =>
    routes.object.refresh(ctx, invalid({ spec: { name: "" } })),
  ).rejects.toThrow(/invalid model input/);
});

it("model method args are validated and default applied", async ({
  expect,
}) => {
  const result = await routes.object.apply(fakeContext("k"), {
    spec: { name: "httpbin" },
  });

  expect(result).toEqual({
    key: "k",
    name: "httpbin",
    allowRecreate: false,
    target: null,
  });

  await expect(() =>
    routes.object.apply(
      fakeContext("k"),
      invalid({ spec: { name: "httpbin" }, allowRecreate: "yes" }),
    ),
  ).rejects.toThrow(/invalid model input/);
  await expect(() =>
    routes.object.apply(
      fakeContext("k"),
      invalid({ spec: { name: "httpbin" }, target: "c" }),
    ),
  ).rejects.toThrow(/invalid model input/);
  await expect(() =>
    routes.object.apply(
      fakeContext("k"),
      invalid({ spec: { name: "httpbin" }, unknown: true }),
    ),
  ).rejects.toThrow(/invalid model input/);
});

it("model methods without args receive no args", async ({ expect }) => {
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

  expect(received).not.toHaveProperty("args");
});

it("model custom methods cannot replace lifecycle handlers", ({ expect }) => {
  expect(() =>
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
  ).toThrow(/Model method 'refresh' is reserved/);
});

it("model object options are forwarded to restate", ({ expect }) => {
  expect(routes.description).toBe("model used by the defineModel tests");
  expect(routes.metadata).toEqual({ owner: "lab" });
  expect(routes.options).toEqual({ enableLazyState: true });
});

it("model custom methods are registered next to the lifecycle handlers", async ({
  expect,
}) => {
  const result = await routes.object.describe(fakeContext("k"), {
    spec: { name: "httpbin" },
  });

  expect(result).toEqual({ name: "httpbin" });
  expect(Object.keys(routes.object).sort()).toEqual([
    "apply",
    "describe",
    "destroy",
    "refresh",
    "status",
  ]);
});

it("refresh persists observation and status reads it without remote work", async ({
  expect,
}) => {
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

  expect(await inspectedRoutes.object.status(ctx)).toBe(null);
  await inspectedRoutes.object.refresh(ctx, {
    spec: { name: "httpbin", replicas: 2 },
  });
  const snapshot = await inspectedRoutes.object.status(ctx);

  expect(refreshCalls).toBe(1);
  expect(applyCalls).toBe(0);
  expect(snapshot?.schemaVersion).toBe(1);
  expect(snapshot?.desired.spec).toEqual({ name: "httpbin", replicas: 2 });
  expect(snapshot?.desired.specDigest ?? "").toMatch(/^[a-f0-9]{64}$/);
  expect(snapshot?.observation?.observed).toEqual({ replicas: 2 });
  expect(snapshot?.observation?.converged).toBe(true);
  expect(snapshot?.observation?.specDigest).toBe(snapshot?.desired.specDigest);
  expect(snapshot?.lastApply).toBe(null);

  await inspectedRoutes.object.status(ctx);
  expect(refreshCalls).toBe(1);
});

it("apply records its result and a fresh post-apply observation", async ({
  expect,
}) => {
  const ctx = fakeContext("resource-a");
  const result = await routes.object.apply(ctx, {
    spec: { name: "httpbin", replicas: 3 },
  });
  const snapshot = await routes.object.status(ctx);

  expect(result).toEqual({
    key: "resource-a",
    name: "httpbin",
    allowRecreate: false,
    target: null,
  });
  expect(snapshot?.lastApply?.status).toBe("succeeded");
  expect(snapshot?.lastApply?.result).toEqual(result);
  expect(snapshot?.observation?.observed).toEqual({
    key: "resource-a",
  });
  expect(snapshot?.observation?.specDigest).toBe(snapshot?.desired.specDigest);
});

it("failed apply sanitizes errors and leaves the old observation marked stale", async ({
  expect,
}) => {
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

  await expect(() =>
    failingRoutes.object.apply(ctx, {
      spec: { name: secret, replicas: 2 },
    }),
  ).rejects.toThrow(new RegExp(secret));
  const after = await failingRoutes.object.status(ctx);

  expect(after?.desired.spec).toEqual({ replicas: 2 });
  expect(after?.lastApply?.status).toBe("failed");
  expect(after?.lastApply?.error?.includes(secret)).toBe(false);
  expect(after?.lastApply?.error ?? "").toMatch(/\[redacted\]/);
  expect(after?.observation).toEqual(before?.observation);
  expect(after?.observation?.specDigest).not.toBe(after?.desired.specDigest);
});

it("destroy clears only the standard live snapshot", async ({ expect }) => {
  const ctx = fakeContext("resource-a");
  await routes.object.refresh(ctx, { spec: { name: "httpbin" } });
  ctx.state.set("config/current", { digest: "resource-specific" });

  await routes.object.destroy(ctx, { spec: { name: "httpbin" } });

  expect(await routes.object.status(ctx)).toBe(null);
  expect(ctx.state.get("config/current")).toEqual({
    digest: "resource-specific",
  });
  expect(ctx.state.has(RESOURCE_STATE_KEY)).toBe(false);
});
