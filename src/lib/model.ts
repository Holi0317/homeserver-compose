import type * as restate from "@restatedev/restate-sdk";
import * as z from "zod";

export type ModelContext = Pick<restate.ObjectContext, "run">;

/** Standard Restate model-method envelope for the desired resource spec. */
export function modelSpecInput<Schema extends z.ZodType>(schema: Schema) {
  return z.strictObject({ spec: schema });
}

/**
 * Parse invocation input without creating another journal output. Resource
 * specs can contain file content, which is already present in the invocation
 * and must not be duplicated by a ctx.run result.
 */
export function parseModelInput<Schema extends z.ZodType>(
  schema: Schema,
  input: unknown,
): z.output<Schema> {
  return schema.parse(input);
}
