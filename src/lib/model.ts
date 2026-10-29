import * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";

export type ModelContext = Pick<restate.ObjectContext, "run">;

/** Zod object schema for the per-invocation arguments of one method. */
export type ModelArgsSchema = z.ZodObject<any, any>;

/**
 * Context handed to every model method handler.
 *
 * `spec` is the validated resource spec (model level), `args` are the
 * validated per-invocation arguments of the method. `args` is absent when the
 * method does not declare an args schema.
 */
export type ModelMethodContext<
  Spec,
  Args extends ModelArgsSchema | undefined,
> = [Args] extends [ModelArgsSchema]
  ? {
      ctx: restate.ObjectContext;
      /** Object key: the resource identity of this instance. */
      key: string;
      spec: Spec;
      args: z.output<Args>;
    }
  : {
      ctx: restate.ObjectContext;
      /** Object key: the resource identity of this instance. */
      key: string;
      spec: Spec;
    };

/** One model method: optional args schema plus the handler implementation. */
export interface ModelMethod<
  Spec extends z.ZodType,
  Args extends ModelArgsSchema | undefined,
  Out,
> {
  /** Per-invocation arguments, merged into the `{ spec, ...args }` input. */
  args?: Args;
  /** Human-readable description, forwarded to the Restate handler. */
  description?: string;
  /** Arbitrary key/value metadata, forwarded to the Restate handler. */
  metadata?: Record<string, string>;
  handler: (input: ModelMethodContext<z.output<Spec>, Args>) => Out;
}

/**
 * Custom methods of a model. The args schema of a custom method is validated
 * at runtime and typed on the generated Restate client, but the handler sees
 * `args` as `any` (a record cannot carry per-method type parameters).
 */
export type ModelMethods<Spec extends z.ZodType> = Record<
  string,
  {
    args?: ModelArgsSchema;
    description?: string;
    metadata?: Record<string, string>;
    handler: (input: ModelMethodContext<z.output<Spec>, any>) => unknown;
  }
>;

/** Wire shape of a method invocation: the spec plus the method arguments. */
type EnvelopeInput<
  Spec extends z.ZodType,
  Args extends ModelArgsSchema | undefined,
> = { spec: z.input<Spec> } & ([Args] extends [ModelArgsSchema]
  ? z.input<Args>
  : unknown);

type RestateHandler<
  Spec extends z.ZodType,
  Args extends ModelArgsSchema | undefined,
  Out,
> = (
  ctx: restate.ObjectContext,
  input: EnvelopeInput<Spec, Args>,
) => Promise<Awaited<Out>>;

type ArgsOfMethod<Method> = Method extends { args: infer Args }
  ? Args extends ModelArgsSchema
    ? Args
    : undefined
  : undefined;

type OutOfMethod<Method> = Method extends {
  handler: (...args: never[]) => infer Out;
}
  ? Out
  : never;

type CustomHandler<Spec extends z.ZodType, Method> = (
  ctx: restate.ObjectContext,
  input: EnvelopeInput<Spec, ArgsOfMethod<Method>>,
) => Promise<Awaited<OutOfMethod<Method>>>;

/**
 * Marker for "this model has no destroy handler". A default type argument
 * keeps `destroy` optional without an extra boolean type parameter.
 */
export interface DestroyAbsent {
  readonly destroyAbsent: true;
}

/**
 * Handlers of the custom methods.
 *
 * When a model declares no `methods`, the type parameter falls back to its
 * constraint (an index signature); that case contributes no handlers.
 */
type CustomHandlers<Spec extends z.ZodType, Methods> = [string] extends [
  keyof Methods,
]
  ? unknown
  : { [K in keyof Methods]: CustomHandler<Spec, Methods[K]> };

type ModelHandlers<
  Spec extends z.ZodType,
  CheckArgs extends ModelArgsSchema | undefined,
  CheckOut,
  ApplyArgs extends ModelArgsSchema | undefined,
  ApplyOut,
  DestroyArgs extends ModelArgsSchema | undefined,
  DestroyOut,
  Methods,
> = {
  check: RestateHandler<Spec, CheckArgs, CheckOut>;
  apply: RestateHandler<Spec, ApplyArgs, ApplyOut>;
} & (DestroyOut extends DestroyAbsent
  ? unknown
  : { destroy: RestateHandler<Spec, DestroyArgs, DestroyOut> }) &
  CustomHandlers<Spec, Methods>;

const RESERVED_METHODS = ["check", "apply", "destroy"] as const;

/**
 * Build the Restate input schema of one method: the strict spec envelope
 * extended with the method arguments.
 */
function envelopeSchema(
  spec: z.ZodType,
  args: ModelArgsSchema | undefined,
): z.ZodObject<any, any> {
  const base = z.strictObject({ spec });
  if (!args) return base;
  const shape = args.shape as Record<string, z.ZodType>;
  if ("spec" in shape) {
    throw new Error("Model method argument 'spec' is reserved");
  }
  return base.extend(shape);
}

/** A wrapped model method, ready to be registered as a Restate handler. */
type WrappedHandler = (
  ctx: restate.ObjectContext,
  input: unknown,
) => Promise<unknown>;

/**
 * Parse the method input.
 *
 * Invalid input is a permanent error: it must fail the invocation instead of
 * being retried forever.
 */
function parseInput(schema: z.ZodObject<any, any>, input: unknown): unknown {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const detail = result.error.issues
    .map((issue) => {
      const path = issue.path.join(".");
      return path === "" ? issue.message : `${path}: ${issue.message}`;
    })
    .join("; ");
  throw new TerminalError(`invalid model input: ${detail}`);
}

/**
 * Wrap a model method into a Restate handler.
 *
 * The input is parsed synchronously: specs can carry file content that is
 * already part of the invocation, and parsing must not journal a second copy
 * of it.
 */
function toRestateHandler<
  Spec extends z.ZodType,
  Args extends ModelArgsSchema | undefined,
  Out,
>(spec: Spec, method: ModelMethod<Spec, Args, Out>): WrappedHandler {
  const schema = envelopeSchema(spec, method.args);
  const argKeys = method.args ? Object.keys(method.args.shape) : [];
  return async (ctx, input) => {
    const parsed = parseInput(schema, input) as Record<string, unknown>;
    const args =
      argKeys.length === 0
        ? undefined
        : Object.fromEntries(argKeys.map((key) => [key, parsed[key]]));
    return await method.handler({
      ctx,
      key: ctx.key,
      spec: parsed.spec as z.output<Spec>,
      ...(args === undefined ? {} : { args }),
    } as ModelMethodContext<z.output<Spec>, Args>);
  };
}

/**
 * Runtime view of a model definition.
 *
 * The SDK type only exposes the object name; the registered handlers and the
 * forwarded object options are reachable at runtime.
 */
export interface ModelRoutes<Handlers> {
  /** Registered Restate handlers, keyed by method name. */
  object: Handlers;
  description?: string;
  metadata?: Record<string, string>;
  options?: restate.ObjectOptions;
}

/** Read the registered handlers and object options of a model. */
export function modelRoutes<Name extends string, Handlers>(
  model: restate.VirtualObjectDefinition<Name, Handlers>,
): ModelRoutes<Handlers> {
  return model as unknown as ModelRoutes<Handlers>;
}

/**
 * Define a Restate resource object.
 *
 * The model owns the resource contract: the object name, the Zod schema of
 * the desired resource spec, and the lifecycle handlers. `check` and `apply`
 * are required, `destroy` is optional, and extra handlers live under
 * `methods`.
 *
 * Every method receives `{ ctx, key, spec, args }`. `spec` is the validated
 * resource spec; `args` are the validated per-invocation arguments and are
 * absent when the method declares no `args` schema. The Restate input of a
 * method is `{ spec, ...args }`.
 */
export function defineModel<
  const Name extends string,
  Spec extends z.ZodType,
  Methods extends ModelMethods<Spec>,
  CheckArgs extends ModelArgsSchema | undefined = undefined,
  CheckOut = unknown,
  ApplyArgs extends ModelArgsSchema | undefined = undefined,
  ApplyOut = unknown,
  DestroyArgs extends ModelArgsSchema | undefined = undefined,
  DestroyOut = DestroyAbsent,
>(definition: {
  /** Restate object name. */
  name: Name;
  /** Zod schema of the desired resource spec. */
  spec: Spec;
  /** Human-readable description, forwarded to the Restate object. */
  description?: string;
  /** Arbitrary key/value metadata, forwarded to the Restate object. */
  metadata?: Record<string, string>;
  /** Restate object options, forwarded as-is. */
  options?: restate.ObjectOptions;
  /** Report whether the resource is converged. */
  check: ModelMethod<Spec, CheckArgs, CheckOut>;
  /** Converge the resource onto the desired spec. */
  apply: ModelMethod<Spec, ApplyArgs, ApplyOut>;
  /** Remove the resource owned by the model. */
  destroy?: ModelMethod<Spec, DestroyArgs, DestroyOut>;
  /** Additional handlers of the resource. */
  methods?: Methods;
}): restate.VirtualObjectDefinition<
  Name,
  ModelHandlers<
    Spec,
    CheckArgs,
    CheckOut,
    ApplyArgs,
    ApplyOut,
    DestroyArgs,
    DestroyOut,
    Methods
  >
> {
  const methods = definition.methods ?? ({} as Methods);
  for (const reserved of RESERVED_METHODS) {
    if (reserved in methods) {
      throw new Error(`Model method '${reserved}' is reserved`);
    }
  }

  const withHandlerOptions = (
    method: { description?: string; metadata?: Record<string, string> },
    handler: WrappedHandler,
  ): WrappedHandler => {
    if (!method.description && !method.metadata) return handler;
    return restate.handlers.object.exclusive(
      { description: method.description, metadata: method.metadata },
      handler,
    );
  };

  const handlers = {
    check: withHandlerOptions(
      definition.check,
      toRestateHandler(definition.spec, definition.check),
    ),
    apply: withHandlerOptions(
      definition.apply,
      toRestateHandler(definition.spec, definition.apply),
    ),
    ...(definition.destroy
      ? {
          destroy: withHandlerOptions(
            definition.destroy,
            toRestateHandler(definition.spec, definition.destroy),
          ),
        }
      : {}),
    ...Object.fromEntries(
      Object.entries(methods).map(([name, method]) => [
        name,
        withHandlerOptions(method, toRestateHandler(definition.spec, method)),
      ]),
    ),
  };

  type Handlers = ModelHandlers<
    Spec,
    CheckArgs,
    CheckOut,
    ApplyArgs,
    ApplyOut,
    DestroyArgs,
    DestroyOut,
    Methods
  >;

  return restate.object<Name, Handlers>({
    name: definition.name,
    handlers: handlers as restate.ObjectOpts<Handlers>,
    description: definition.description,
    metadata: definition.metadata,
    options: definition.options,
  });
}
