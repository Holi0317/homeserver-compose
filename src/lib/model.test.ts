import assert from "node:assert/strict";
import test from "node:test";
import * as z from "zod";
import { modelSpecInput, parseModelInput } from "./model.ts";

test("model inputs require a strict spec envelope", () => {
  const schema = modelSpecInput(z.strictObject({ name: z.string().min(1) }));

  assert.deepEqual(parseModelInput(schema, { spec: { name: "httpbin" } }), {
    spec: { name: "httpbin" },
  });
  assert.throws(() => parseModelInput(schema, { name: "httpbin" }), z.ZodError);
  assert.throws(
    () =>
      parseModelInput(schema, {
        spec: { name: "httpbin" },
        unexpected: true,
      }),
    z.ZodError,
  );
});
