import assert from "node:assert/strict";
import test from "node:test";
import type * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import { defineModel, modelRoutes } from "./model.ts";

const SpecSchema = z.strictObject({
  name: z.string().min(1),
  replicas: z.number().int().optional(),
});

const ApplyArgsSchema = z.strictObject({
  allowRecreate: z.boolean().default(false),
  target: z.enum(["a", "b"]).optional(),
});

/** Minimal object context: models only need the key and `run`. */
function fakeContext(key: string): restate.ObjectContext {
  return {
    key,
    run: async <T>(fn: () => T | Promise<T>) => await fn(),
  } as unknown as restate.ObjectContext;
}

/** Inputs that the type system rejects but the runtime must reject too. */
function invalid(value: unknown): never {
  return value as never;
}

const model = defineModel({
  name: "TestModel",
  spec: SpecSchema,
  description: "model used by the defineModel tests",
  metadata: { owner: "lab" },
  options: { enableLazyState: true },
  check: {
    handler: async ({ ctx, key, spec }) => ({
      converged: spec.name.length > 0,
      key,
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
  const result = await routes.object.check(fakeContext("/etc/example.conf"), {
    spec: { name: "httpbin", replicas: 2 },
  });

  assert.deepEqual(result, {
    converged: true,
    key: "/etc/example.conf",
    hasRun: true,
  });
});

test("model method input requires a strict spec envelope", async () => {
  const ctx = fakeContext("k");

  await assert.rejects(
    () => routes.object.check(ctx, invalid({ name: "httpbin" })),
    TerminalError,
  );
  await assert.rejects(
    () =>
      routes.object.check(
        ctx,
        invalid({ spec: { name: "httpbin" }, extra: true }),
      ),
    /invalid model input/,
  );
  await assert.rejects(
    () => routes.object.check(ctx, invalid({ spec: { name: "" } })),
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
    check: {
      handler: async (input) => {
        received = input as unknown as Record<string, unknown>;
        return { ok: true };
      },
    },
    apply: {
      handler: async () => ({ ok: true }),
    },
  });

  await modelRoutes(noArgs).object.check(fakeContext("k"), {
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
        check: { handler: async () => undefined },
        apply: { handler: async () => undefined },
        methods: { check: { handler: async () => undefined } },
      }),
    /Model method 'check' is reserved/,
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
    "check",
    "describe",
    "destroy",
  ]);
});
