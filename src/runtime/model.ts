import { createHash } from "node:crypto";
import * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";

export type ModelContext = Pick<restate.ObjectContext, "run">;

/** Reserved object-state key used for resource inventory and inspection. */
export const RESOURCE_STATE_KEY = "resource/current";

/** Latest desired, observed, and apply state of one resource instance. */
export interface ResourceSnapshot<
  Spec = unknown,
  Observed = unknown,
  ApplyResult = unknown,
> {
  schemaVersion: 1;
  desired: {
    /** Model-defined safe projection; not an implicit input to apply. */
    spec: Spec;
    specDigest: string;
    recordedAt: string;
  };
  observation: {
    /** Identifies the desired spec this observation was evaluated against. */
    specDigest: string;
    observed: Observed;
    converged: boolean;
    observedAt: string;
  } | null;
  lastApply: {
    status: "succeeded" | "failed";
    finishedAt: string;
    result?: ApplyResult;
    error?: string;
  } | null;
}

/** Result required from a resource refresh handler. */
export interface ModelRefreshResult<Observed = unknown> {
  converged: boolean;
  observed: Observed;
}

/**
 * Format an error for durable inspection, removing model-supplied secrets.
 * Stack traces are deliberately excluded because they may contain arguments.
 */
export function modelErrorMessage(
  error: unknown,
  sensitiveValues: Array<string | undefined> = [],
): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const value of sensitiveValues) {
    if (value) message = message.replaceAll(value, "[redacted]");
  }
  return message;
}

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
> = {
  ctx: ModelHandlerContext<Kind>;
  /** Object key: the resource identity of this instance. */
  key: string;
  spec: Spec;
} & ([Args] extends [ModelArgsSchema] ? { args: z.output<Args> } : unknown);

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
  RefreshOut extends ModelRefreshResult | Promise<ModelRefreshResult>,
  ApplyArgs extends ModelArgsSchema | undefined,
  ApplyOut,
  DestroyArgs extends ModelArgsSchema | undefined,
  DestroyOut,
  Methods,
> = {
  refresh: RestateHandler<Spec, undefined, RefreshOut>;
  apply: RestateHandler<Spec, ApplyArgs, ApplyOut>;
  status: (
    ctx: restate.ObjectSharedContext,
  ) => Promise<ResourceSnapshot | null>;
} & (DestroyOut extends DestroyAbsent
  ? unknown
  : { destroy: RestateHandler<Spec, DestroyArgs, DestroyOut> }) &
  CustomHandlers<Spec, Methods>;

const RESERVED_METHODS = ["refresh", "apply", "destroy", "status"] as const;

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
 * Prepare a model method so custom handlers and lifecycle wrappers share the
 * same strict input parsing. Apply uses the prepared refresh invocation
 * directly after mutation; calling the same object through Restate would
 * deadlock behind its own exclusive handler.
 */
function prepareMethod<
  Spec extends z.ZodType,
  Args extends ModelArgsSchema | undefined,
  Out,
  HandlerSpec extends z.ZodType = Spec,
>(spec: Spec, method: ModelMethod<HandlerSpec, Args, Out>) {
  const schema = envelopeSchema(spec, method.args);
  const argKeys = method.args ? Object.keys(method.args.shape) : [];
  const invoke = method.handler as (
    input: ModelMethodContext<z.output<HandlerSpec>, Args>,
  ) => Out;
  return {
    parse(
      ctx: restate.ObjectContext | restate.ObjectSharedContext,
      input: unknown,
    ): ModelMethodContext<z.output<Spec>, Args> {
      // Parse synchronously: specs can carry file content already present in
      // the invocation, and parsing must not journal a second copy.
      const parsed = parseInput(schema, input) as Record<string, unknown>;
      const args =
        argKeys.length === 0
          ? undefined
          : Object.fromEntries(argKeys.map((key) => [key, parsed[key]]));
      return {
        ctx,
        key: ctx.key,
        spec: parsed.spec as z.output<Spec>,
        ...(args === undefined ? {} : { args }),
      } as ModelMethodContext<z.output<Spec>, Args>;
    },
    async invoke(
      call: ModelMethodContext<z.output<HandlerSpec>, Args>,
    ): Promise<Awaited<Out>> {
      return await invoke(call);
    },
  };
}

function toRestateHandler<
  Spec extends z.ZodType,
  Args extends ModelArgsSchema | undefined,
  Out,
>(spec: Spec, method: ModelMethod<Spec, Args, Out>): WrappedHandler {
  const prepared = prepareMethod(spec, method);
  return async (
    ctx: restate.ObjectContext | restate.ObjectSharedContext,
    input: unknown,
  ) => await prepared.invoke(prepared.parse(ctx, input));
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
 * Define a Restate resource object with a persistent inspection snapshot.
 *
 * Refresh and apply receive an explicit desired spec. Both record its safe
 * projection before remote work; successful operations also record actual
 * observations. Apply invokes refresh directly after mutation so its status
 * never assumes that a successful mutation means convergence. Destroy clears
 * only the standard snapshot, preserving resource-specific object state.
 *
 * The generated shared status handler returns the last snapshot without
 * remote I/O. Custom methods retain the normal `{ spec, ...args }` envelope;
 * lifecycle refresh/apply/destroy handlers are always exclusive.
 */
export function defineModel<
  const Name extends string,
  Spec extends z.ZodType,
  Methods extends ModelMethods<Spec>,
  RefreshOut extends ModelRefreshResult | Promise<ModelRefreshResult> =
    ModelRefreshResult,
  ApplyArgs extends ModelArgsSchema | undefined = undefined,
  ApplyOut = unknown,
  DestroyArgs extends ModelArgsSchema | undefined = undefined,
  DestroyOut = DestroyAbsent,
  PreparedSpec extends z.output<Spec> = z.output<Spec>,
>(definition: {
  /** Restate object name. */
  name: Name;
  /** Zod schema of the desired resource spec. */
  spec: Spec;
  /** Resolve worker-local inputs once for the apply/refresh lifecycle. */
  resolveSpec?: (
    ctx: ModelContext,
    spec: z.output<Spec>,
  ) => Promise<PreparedSpec>;
  /** Safe spec projection persisted indefinitely in object KV. */
  snapshotSpec: (spec: NoInfer<PreparedSpec>) => unknown;
  /** Optional projection for apply results that contain sensitive data. */
  snapshotApplyResult?: (result: Awaited<ApplyOut>) => unknown;
  /** Sanitize an apply failure before persisting it. */
  snapshotError?: (error: unknown, spec: NoInfer<PreparedSpec>) => string;
  /** Human-readable description, forwarded to the Restate object. */
  description?: string;
  /** Arbitrary key/value metadata, forwarded to the Restate object. */
  metadata?: Record<string, string>;
  /** Restate object options, forwarded as-is. */
  options?: restate.ObjectOptions;
  /** Read actual state without remote mutation and record the observation. */
  refresh: ExclusiveModelMethod<
    z.ZodType<NoInfer<PreparedSpec>>,
    undefined,
    RefreshOut
  >;
  /** Converge the resource onto the desired spec. */
  apply: ExclusiveModelMethod<
    z.ZodType<NoInfer<PreparedSpec>>,
    ApplyArgs,
    ApplyOut
  >;
  /** Remove the resource owned by the model and its live snapshot. */
  destroy?: ExclusiveModelMethod<Spec, DestroyArgs, DestroyOut>;
  /** Additional handlers of the resource. */
  methods?: Methods;
}): restate.VirtualObjectDefinition<
  Name,
  ModelHandlers<
    Spec,
    RefreshOut,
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

  const refresh = prepareMethod(definition.spec, definition.refresh);
  const apply = prepareMethod(definition.spec, definition.apply);
  const destroy = definition.destroy
    ? prepareMethod(definition.spec, definition.destroy)
    : undefined;
  const now = async (ctx: restate.ObjectContext) =>
    new Date(await ctx.date.now()).toISOString();
  const specDigest = (spec: PreparedSpec) =>
    createHash("sha256").update(JSON.stringify(spec)).digest("hex");
  const recordDesired = async (
    ctx: restate.ObjectContext,
    spec: PreparedSpec,
  ): Promise<ResourceSnapshot> => {
    const current = await ctx.get<ResourceSnapshot>(RESOURCE_STATE_KEY);
    const snapshot: ResourceSnapshot = {
      schemaVersion: 1,
      desired: {
        spec: definition.snapshotSpec(spec),
        specDigest: specDigest(spec),
        recordedAt: await now(ctx),
      },
      observation: current?.observation ?? null,
      lastApply: current?.lastApply ?? null,
    };
    ctx.set(RESOURCE_STATE_KEY, snapshot);
    return snapshot;
  };
  const withObservation = (
    snapshot: ResourceSnapshot,
    result: ModelRefreshResult,
    observedAt: string,
  ): ResourceSnapshot => ({
    ...snapshot,
    observation: {
      specDigest: snapshot.desired.specDigest,
      observed: result.observed,
      converged: result.converged,
      observedAt,
    },
  });

  const refreshHandler: ExclusiveWrappedHandler = async (ctx, input) => {
    const call = refresh.parse(ctx, input);
    const spec = definition.resolveSpec
      ? await definition.resolveSpec(ctx, call.spec)
      : (call.spec as PreparedSpec);
    const snapshot = await recordDesired(ctx, spec);
    const result = await refresh.invoke({ ...call, spec });
    ctx.set(
      RESOURCE_STATE_KEY,
      withObservation(snapshot, result, await now(ctx)),
    );
    return result;
  };

  const applyHandler: ExclusiveWrappedHandler = async (ctx, input) => {
    const call = apply.parse(ctx, input);
    const spec = definition.resolveSpec
      ? await definition.resolveSpec(ctx, call.spec)
      : (call.spec as PreparedSpec);
    const snapshot = await recordDesired(ctx, spec);
    try {
      const result = await apply.invoke({ ...call, spec });
      const refreshed = await refresh.invoke({
        ctx,
        key: ctx.key,
        spec,
      });
      const finishedAt = await now(ctx);
      ctx.set(RESOURCE_STATE_KEY, {
        ...withObservation(snapshot, refreshed, finishedAt),
        lastApply: {
          status: "succeeded",
          finishedAt,
          result: definition.snapshotApplyResult
            ? definition.snapshotApplyResult(result)
            : result,
        },
      });
      return result;
    } catch (error) {
      ctx.set(RESOURCE_STATE_KEY, {
        ...snapshot,
        lastApply: {
          status: "failed",
          finishedAt: await now(ctx),
          error: definition.snapshotError
            ? definition.snapshotError(error, spec)
            : modelErrorMessage(error),
        },
      });
      throw error;
    }
  };

  const destroyHandler: ExclusiveWrappedHandler = async (ctx, input) => {
    const method = destroy!;
    const result = await method.invoke(method.parse(ctx, input));
    ctx.clear(RESOURCE_STATE_KEY);
    return result;
  };

  const statusHandler: SharedWrappedHandler = async (ctx) =>
    await ctx.get<ResourceSnapshot>(RESOURCE_STATE_KEY);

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
    refresh: withHandlerOptions(definition.refresh, refreshHandler),
    apply: withHandlerOptions(definition.apply, applyHandler),
    status: withHandlerOptions(
      {
        kind: "shared",
        description: "Read the latest resource snapshot without remote I/O",
      },
      statusHandler,
    ),
    ...(definition.destroy
      ? {
          destroy: withHandlerOptions(definition.destroy, destroyHandler),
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
    RefreshOut,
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
