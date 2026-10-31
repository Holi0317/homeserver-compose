import * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";

export type ModelContext = Pick<restate.ObjectContext, "run">;

/** Zod object schema for the per-invocation arguments of one method. */
export type ModelArgsSchema = z.ZodObject<any, any>;

/**
 * Handler concurrency of one model method.
 *
 * `exclusive` (the default) runs one invocation per object key at a time.
 * `shared` runs invocations concurrently for the same key; shared handlers
 * cannot write object state.
 */
export type ModelMethodKind = "exclusive" | "shared";

/** Context of an exclusive handler: full object context, state writes allowed. */
export type ExclusiveHandlerContext = restate.ObjectContext;

/** Context of a shared handler: concurrent per key, no state writes. */
export type SharedHandlerContext = restate.ObjectSharedContext;

/** Context handed to a handler of the given kind. */
export type ModelHandlerContext<Kind extends ModelMethodKind> =
  Kind extends "shared" ? SharedHandlerContext : ExclusiveHandlerContext;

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
  Kind extends ModelMethodKind = "exclusive",
> = [Args] extends [ModelArgsSchema]
  ? {
      ctx: ModelHandlerContext<Kind>;
      /** Object key: the resource identity of this instance. */
      key: string;
      spec: Spec;
      args: z.output<Args>;
    }
  : {
      ctx: ModelHandlerContext<Kind>;
      /** Object key: the resource identity of this instance. */
      key: string;
      spec: Spec;
    };

/** Fields shared by every model method definition. */
interface ModelMethodOptions<Args extends ModelArgsSchema | undefined> {
  /** Per-invocation arguments, merged into the `{ spec, ...args }` input. */
  args?: Args;
  /** Human-readable description, forwarded to the Restate handler. */
  description?: string;
  /** Arbitrary key/value metadata, forwarded to the Restate handler. */
  metadata?: Record<string, string>;
}

/** A model method that owns its object key while it runs. */
export type ExclusiveModelMethod<
  Spec extends z.ZodType,
  Args extends ModelArgsSchema | undefined,
  Out,
> = ModelMethodOptions<Args> & {
  kind?: "exclusive";
  handler: (
    input: ModelMethodContext<z.output<Spec>, Args, "exclusive">,
  ) => Out;
};

/** A model method that runs concurrently with the shared handlers of its key. */
export type SharedModelMethod<
  Spec extends z.ZodType,
  Args extends ModelArgsSchema | undefined,
  Out,
> = ModelMethodOptions<Args> & {
  kind: "shared";
  handler: (input: ModelMethodContext<z.output<Spec>, Args, "shared">) => Out;
};

/**
 * One model method: optional args schema plus the handler implementation.
 *
 * The `kind` field selects the handler concurrency. An exclusive handler owns
 * the object key while it runs and may write object state; a shared handler
 * runs concurrently with other shared handlers of the same key and may not
 * write state.
 */
export type ModelMethod<
  Spec extends z.ZodType,
  Args extends ModelArgsSchema | undefined,
  Out,
> = ExclusiveModelMethod<Spec, Args, Out> | SharedModelMethod<Spec, Args, Out>;

/** Handler kind of a model method definition. */
export type MethodKindOf<Method> = Method extends { kind: "shared" }
  ? "shared"
  : "exclusive";

/**
 * Custom methods of a model. The args schema of a custom method is validated
 * at runtime and typed on the generated Restate client, but the handler sees
 * `args` as `any` (a record cannot carry per-method type parameters).
 */
export type ModelMethods<Spec extends z.ZodType> = Record<
  string,
  | (ModelMethodOptions<ModelArgsSchema> & {
      kind?: "exclusive";
      handler: (
        input: ModelMethodContext<z.output<Spec>, any, "exclusive">,
      ) => unknown;
    })
  | (ModelMethodOptions<ModelArgsSchema> & {
      kind: "shared";
      handler: (
        input: ModelMethodContext<z.output<Spec>, any, "shared">,
      ) => unknown;
    })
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
  ctx: ModelHandlerContext<MethodKindOf<Method>>,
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

/**
 * A wrapped model method, ready to be registered as a Restate handler.
 *
 * Exclusive handlers receive the object context, shared handlers the shared
 * context; the wrapper itself accepts both.
 */
type ExclusiveWrappedHandler = (
  ctx: restate.ObjectContext,
  input: unknown,
) => Promise<unknown>;

type SharedWrappedHandler = (
  ctx: restate.ObjectSharedContext,
  input: unknown,
) => Promise<unknown>;

type WrappedHandler = ExclusiveWrappedHandler | SharedWrappedHandler;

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
  const invoke = method.handler as (
    input: ModelMethodContext<z.output<Spec>, Args>,
  ) => Out;
  return async (
    ctx: restate.ObjectContext | restate.ObjectSharedContext,
    input: unknown,
  ) => {
    const parsed = parseInput(schema, input) as Record<string, unknown>;
    const args =
      argKeys.length === 0
        ? undefined
        : Object.fromEntries(argKeys.map((key) => [key, parsed[key]]));
    return await invoke({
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
 *
 * A custom method may declare `kind: "shared"`. Shared handlers run
 * concurrently with the other shared handlers of the same object key instead
 * of queueing behind them, and they cannot write object state. The lifecycle
 * handlers `check`, `apply` and `destroy` are always exclusive.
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
  check: ExclusiveModelMethod<Spec, CheckArgs, CheckOut>;
  /** Converge the resource onto the desired spec. */
  apply: ExclusiveModelMethod<Spec, ApplyArgs, ApplyOut>;
  /** Remove the resource owned by the model. */
  destroy?: ExclusiveModelMethod<Spec, DestroyArgs, DestroyOut>;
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
    method: {
      kind?: ModelMethodKind;
      description?: string;
      metadata?: Record<string, string>;
    },
    handler: WrappedHandler,
  ): WrappedHandler => {
    const options = {
      description: method.description,
      metadata: method.metadata,
    };
    if (method.kind === "shared") {
      return restate.handlers.object.shared(
        options,
        handler as SharedWrappedHandler,
      );
    }
    if (!method.description && !method.metadata) return handler;
    return restate.handlers.object.exclusive(options, handler);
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
