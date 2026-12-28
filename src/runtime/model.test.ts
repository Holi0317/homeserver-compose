import { expectTypeOf, it } from "vitest";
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
      handler: async (input) => {
        expectTypeOf<"args">().not.toExtend<keyof typeof input>();
        return { name: input.spec.name };
      },
    },
    search: {
      kind: "shared",
      args: z.strictObject({
        query: z.string().transform((query) => query.length),
        limit: z.number().default(10),
      }),
      handler: async ({ ctx, spec, args }) => {
        expectTypeOf(ctx).toEqualTypeOf<restate.ObjectSharedContext>();
        expectTypeOf(spec).toEqualTypeOf<z.output<typeof SpecSchema>>();
        expectTypeOf(args).toEqualTypeOf<{ query: number; limit: number }>();
        return { length: args.query, limit: args.limit };
      },
    },
    rename: {
      args: z.strictObject({ newName: z.string() }),
      handler: ({ ctx, args }) => {
        expectTypeOf(ctx).toEqualTypeOf<restate.ObjectContext>();
        expectTypeOf(args).toEqualTypeOf<{ newName: string }>();
        return args.newName;
      },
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
    "rename",
    "search",
    "status",
  ]);
});

it("custom methods parse their own args without changing client inputs", async ({
  expect,
}) => {
  const ctx = fakeContext("k");
  const spec = { name: "httpbin" };
  const { describe, search, rename } = routes.object;
  type Client = restate.Client<restate.VirtualObject<typeof model>>;
  interface SpecEnvelope {
    spec: z.input<typeof SpecSchema>;
  }
  expectTypeOf<Client["search"]>()
    .parameter(0)
    .toEqualTypeOf<
      SpecEnvelope & { query: string; limit?: number | undefined }
    >();
  expectTypeOf<Client["rename"]>()
    .parameter(0)
    .toEqualTypeOf<SpecEnvelope & { newName: string }>();
  expectTypeOf<Client["describe"]>().parameter(0).toEqualTypeOf<SpecEnvelope>();

  const result = await search(ctx, { spec, query: "abc" });
  expectTypeOf(result).toEqualTypeOf<{ length: number; limit: number }>();
  expect(result).toEqual({ length: 3, limit: 10 });
  expect(await rename(ctx, { spec, newName: "api" })).toBe("api");

  await expect(
    search(ctx, invalid({ spec, query: "abc", newName: "api" })),
  ).rejects.toThrow(/invalid model input/);
  await expect(describe(ctx, invalid({ spec, unknown: true }))).rejects.toThrow(
    /invalid model input/,
  );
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

function managedFixture() {
  const effects: unknown[] = [];
  const remote = {
    id: null as number | null,
    applies: 0,
    probes: 0,
    removes: 0,
    drift: false,
    failApply: false,
    failRemove: false,
    inUse: false,
  };
  const spec = {
    target: "server-a",
    content: "sensitive-material",
    preventDestroy: false,
  };
  const owned = defineModel({
    name: "OwnedExample",
    spec: z.strictObject({
      target: z.string(),
      content: z.string(),
      preventDestroy: z.boolean().default(true),
    }),
    snapshotSpec: ({ target }) => ({ target }),
    snapshotError: (error, { content }) => modelErrorMessage(error, [content]),
    refresh: {
      handler: async () => {
        remote.probes++;
        return { converged: !remote.drift, observed: { id: remote.id } };
      },
    },
    apply: {
      handler: async ({ spec, management, managedBinding }) => {
        effects.push({ management, managedBinding });
        remote.applies++;
        const created = remote.id === null;
        remote.id ??= remote.applies;
        if (remote.failApply)
          throw new TerminalError(`apply failed: ${spec.content}`);
        return { created };
      },
    },
    destroy: {
      handler: async () => {
        remote.id = null;
        remote.removes++;
        return { destroyed: true };
      },
    },
    methods: {
      reset: {
        handler: async () => {
          remote.id = null;
        },
      },
    },
    ownership: {
      target: ({ target }) => target,
      protect: ({ preventDestroy }) => preventDestroy,
      destroySpec: z.strictObject({ id: z.int().positive() }),
      check: async ({ destroySpec }) => {
        if (remote.id !== null && remote.id !== destroySpec.id) {
          throw new TerminalError("incarnation changed");
        }
      },
      bind: ({ applied, refreshed, previous }) => {
        const { id } = refreshed.observed;
        return id !== null &&
          (applied.created ||
            (previous.kind === "owned" && previous.destroySpec.id === id))
          ? { kind: "owned", destroySpec: { id } }
          : { kind: "unknown" };
      },
      destroy: async ({ spec }) => {
        if (remote.id === null) return { outcome: "alreadyAbsent" };
        if (remote.id !== spec.id)
          return { outcome: "blocked", reason: "incarnation changed" };
        if (remote.inUse)
          return { outcome: "blocked", reason: "consumer still attached" };
        if (remote.failRemove) throw new TerminalError("remote removal failed");
        remote.id = null;
        remote.removes++;
        return { outcome: "removed" };
      },
    },
  });
  const ctx = fakeContext("owned");
  const model = modelRoutes(owned).object;
  const owner = "WorkflowOne";
  return {
    effects,
    remote,
    spec,
    ctx,
    model,
    owner,
    request: { owner, target: spec.target, version: 1 },
    apply: (expectedVersion: number | null, desired = spec) =>
      model.applyManaged(ctx, {
        owner,
        expectedVersion,
        input: { spec: desired },
      }),
  };
}

it("rejects competing, stale, wrong-target, and unscoped mutations before effects", async ({
  expect,
}) => {
  const { ctx, model, spec, remote, request, apply } = managedFixture();
  await apply(null);
  await expect(
    model.applyManaged(ctx, {
      owner: "WorkflowTwo",
      expectedVersion: request.version,
      input: { spec },
    }),
  ).rejects.toThrow(/claimed by WorkflowOne/);
  await expect(apply(null)).rejects.toThrow(/stale resource version/);
  await expect(apply(1, { ...spec, target: "server-b" })).rejects.toThrow(
    /target/,
  );
  await expect(model.apply(ctx, { spec })).rejects.toThrow(/claimed/);
  await expect(model.destroy(ctx, { spec })).rejects.toThrow(/claimed/);
  await expect(model.reset(ctx, { spec })).rejects.toThrow(/claimed/);
  expect(remote).toMatchObject({ id: 1, applies: 1, removes: 0, probes: 1 });
});

it("refresh only changes observations and cannot claim or reconcile an override", async ({
  expect,
}) => {
  const { ctx, model, spec, request, apply, effects } = managedFixture();
  await model.refresh(ctx, { spec: { ...spec, target: "server-b" } });
  expect(await model.ownershipStatus(ctx)).toBeNull();
  const initial = await apply(null);
  await expect(
    model.overrideApply(ctx, {
      ...request,
      input: { spec },
      reason: " ",
    }),
  ).rejects.toThrow(/invalid model input/);
  const overridden = await model.overrideApply(ctx, {
    ...request,
    input: { spec },
    reason: "Repair drift under operator review",
  });
  expect(overridden.claim).toMatchObject({
    owner: request.owner,
    phase: "overridden",
    version: 2,
    lastOverride: { version: 2, reason: "Repair drift under operator review" },
  });
  await model.refresh(ctx, { spec: { ...spec, target: "server-b" } });
  expect(await model.ownershipStatus(ctx)).toEqual(overridden.claim);
  await expect(model.destroyManaged(ctx, request)).rejects.toThrow(/stale/);
  await expect(
    model.destroyManaged(ctx, { ...request, version: 2 }),
  ).resolves.toMatchObject({
    outcome: "blocked",
    reason: expect.stringMatching(/reconcile/),
  });
  const reconciled = await apply(overridden.claim.version);
  expect(reconciled.claim).toMatchObject({
    owner: initial.claim.owner,
    binding: "owned",
    phase: "reconciled",
    version: 3,
  });
  expect(effects).toEqual([
    { management: "managed", managedBinding: undefined },
    { management: "override", managedBinding: { id: 1 } },
    { management: "managed", managedBinding: { id: 1 } },
  ]);
});

it("retains partial effects and redacts claim and snapshot data after a failed or drifted apply", async ({
  expect,
}) => {
  const { ctx, model, spec, remote, request, apply } = managedFixture();
  remote.failApply = true;
  await expect(apply(null)).rejects.toThrow(/apply failed/);
  expect(remote.id).not.toBeNull();
  await expect(
    model.applyManaged(ctx, {
      owner: "WorkflowTwo",
      expectedVersion: 1,
      input: { spec },
    }),
  ).rejects.toThrow(/claimed by WorkflowOne/);
  expect(JSON.stringify([...ctx.state])).not.toContain(spec.content);
  remote.failApply = false;
  remote.drift = true;
  const retried = await apply(1);
  expect(retried).toMatchObject({
    converged: false,
    claim: { phase: "provisional", version: 2 },
  });
  remote.drift = false;
  const refreshed = await apply(2);
  expect(refreshed).toMatchObject({
    converged: true,
    claim: { binding: "unknown", phase: "provisional" },
  });
  await expect(
    model.forgetManaged(ctx, { ...request, version: 3 }),
  ).resolves.toMatchObject({
    outcome: "blocked",
  });
  await expect(
    model.destroyManaged(ctx, { ...request, version: 3 }),
  ).resolves.toMatchObject({
    outcome: "blocked",
  });
});

it("keeps the current claim and snapshot on identity mismatch, consumers, and remote failure", async ({
  expect,
}) => {
  const { ctx, model, remote, request, apply } = managedFixture();
  const { claim } = await apply(null);
  const snapshot = await model.status(ctx);
  await expect(model.forgetManaged(ctx, request)).resolves.toMatchObject({
    outcome: "blocked",
    reason: expect.stringMatching(/external assertion/),
  });
  remote.id = 99;
  await expect(apply(1)).rejects.toThrow(/incarnation changed/);
  await expect(model.destroyManaged(ctx, request)).resolves.toMatchObject({
    outcome: "blocked",
    reason: "incarnation changed",
  });
  remote.id = 1;
  remote.inUse = true;
  await expect(model.destroyManaged(ctx, request)).resolves.toMatchObject({
    outcome: "blocked",
    reason: "consumer still attached",
  });
  remote.inUse = false;
  remote.failRemove = true;
  await expect(model.destroyManaged(ctx, request)).rejects.toThrow(
    /remote removal failed/,
  );
  expect(remote).toMatchObject({ id: 1, applies: 1, removes: 0 });
  expect(await model.status(ctx)).toEqual(snapshot);
  expect(await model.ownershipStatus(ctx)).toEqual(claim);
});

it("blocks cleanup when a previously stored binding no longer validates", async ({
  expect,
}) => {
  const { ctx, model, remote, request, apply } = managedFixture();
  await apply(null);
  const snapshot = await model.status(ctx);
  ctx.state.set("resource/ownership", {
    target: request.target,
    version: request.version,
    claim: {
      owner: request.owner,
      phase: "reconciled",
      protected: false,
      binding: { kind: "owned", destroySpec: { id: "1" } },
    },
  });
  await expect(apply(1)).rejects.toThrow(/binding needs review/);
  await expect(model.destroyManaged(ctx, request)).resolves.toMatchObject({
    outcome: "blocked",
    reason: expect.stringMatching(/binding needs review/),
  });
  expect(await model.status(ctx)).toEqual(snapshot);
  expect(remote).toMatchObject({ id: 1, applies: 1, removes: 0 });
});

it.for(["removed", "alreadyAbsent"] as const)(
  "retries the %s receipt without touching the successor",
  async (outcome, { expect }) => {
    const { ctx, model, remote, spec, request, apply } = managedFixture();
    await apply(null);
    if (outcome === "alreadyAbsent") remote.id = null;
    const receipt = await model.destroyManaged(ctx, request);
    expect(receipt).toEqual({ ...request, outcome, action: "destroy" });
    expect(await model.status(ctx)).toBeNull();
    expect(await model.ownershipStatus(ctx)).toBeNull();
    const successor = await model.applyManaged(ctx, {
      owner: "WorkflowTwo",
      expectedVersion: null,
      input: { spec },
    });
    const successorSnapshot = await model.status(ctx);
    await expect(model.destroyManaged(ctx, request)).resolves.toEqual(receipt);
    await expect(model.forgetManaged(ctx, request)).rejects.toThrow(
      /receipt does not match/,
    );
    expect(await model.ownershipStatus(ctx)).toEqual(successor.claim);
    expect(await model.status(ctx)).toEqual(successorSnapshot);
    expect(remote).toMatchObject({
      id: 2,
      removes: outcome === "removed" ? 1 : 0,
    });
  },
);

it("preserves effective default protection even if a later apply omits or lowers it", async ({
  expect,
}) => {
  const { ctx, model, spec, remote, request, apply } = managedFixture();
  const { preventDestroy, ...legacySpec } = spec;
  await model.applyManaged(ctx, {
    owner: request.owner,
    expectedVersion: null,
    input: { spec: legacySpec },
  });
  expect(
    (await apply(1, { ...legacySpec, preventDestroy })).claim.protected,
  ).toBe(true);
  await expect(
    model.destroyManaged(ctx, { ...request, version: 2 }),
  ).resolves.toMatchObject({
    outcome: "blocked",
    reason: expect.stringMatching(/protected/),
  });
  expect(remote.removes).toBe(0);
});
