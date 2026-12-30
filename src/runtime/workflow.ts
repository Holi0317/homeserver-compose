import * as restate from "@restatedev/restate-sdk";
import * as z from "zod";
import { sshTarget, type SshTarget } from "../resource/ssh/service.ts";
import { modelErrorMessage } from "./model.ts";
import {
  TransferInput,
  type ClaimStatus,
  type DestroyReceipt,
  type ForgetReceipt,
  type HandoffReceipt,
  type TransferRequest,
} from "./ownership.ts";

type ManagedApply<Handlers> = Handlers extends { applyManaged: infer F }
  ? F
  : never;
type ApplyInput<D> = [ManagedApply<D>] extends [never]
  ? never
  : ManagedApply<D> extends (ctx: never, envelope: infer Envelope) => unknown
    ? Envelope extends { input: infer Input }
      ? Input
      : never
    : never;
type ApplyResult<D> =
  ManagedApply<D> extends (
    ctx: restate.ObjectContext,
    input: never,
  ) => Promise<{ result: infer Result }>
    ? Result
    : never;
const lifecycle = {
  apply: true,
  destroy: true,
  applyManaged: true,
  overrideApply: true,
  destroyManaged: true,
  forgetManaged: true,
  handoffManaged: true,
  transferManaged: true,
  resolveManagedTarget: true,
} as const;
type ModelCalls<Handlers> = Omit<Handlers, keyof typeof lifecycle>;
type CallArgs<F> = F extends (ctx: never, ...args: infer Args) => unknown
  ? Args
  : never;
type CallResult<F> = F extends (
  ctx: never,
  ...args: never[]
) => Promise<infer Result>
  ? Result
  : never;

/** App implementations can dispatch declarations, auxiliary calls, and transport, not raw lifecycle calls. */
export interface WorkflowScope {
  apply<Name extends string, Handlers>(
    model: restate.VirtualObjectDefinition<Name, Handlers>,
    key: string,
    input: ApplyInput<NoInfer<Handlers>>,
  ): restate.RestatePromise<ApplyResult<Handlers>>;
  call<
    Name extends string,
    Handlers,
    Method extends keyof ModelCalls<NoInfer<Handlers>> & string,
  >(
    model: restate.VirtualObjectDefinition<Name, Handlers>,
    key: string,
    method: Method,
    ...args: CallArgs<ModelCalls<Handlers>[Method]>
  ): restate.RestatePromise<CallResult<ModelCalls<Handlers>[Method]>>;
  ssh(profile?: string): SshTarget;
}

interface Address {
  model: string;
  key: string;
}

interface Declaration extends Address {
  claim: ClaimStatus;
}

interface ResourceApplyRequest extends Address {
  owner: string;
  input: unknown;
  previouslyTracked: boolean;
}

interface ManagedOutcome<Result> {
  result: Result;
  converged: boolean;
  claim: ClaimStatus;
}

interface Inventory {
  generation: number;
  active: Declaration[];
  pending: Declaration[];
  /** Addresses are written before dispatch, even if an invocation never returns. */
  attempted: Address[];
  incompleteRun: string | null;
  /** Only present between dispatch and a handled retirement result. */
  retiring?: "prune" | "destroy";
  handoff?: Address & { reason: string };
  outgoing?: Address & TransferRequest;
}

interface CleanupItem extends Address {
  target: string;
  version: number;
  action: "forget" | "destroy";
  blocked?: string;
}

export interface WorkflowOwnerStatus {
  owner: string;
  generation: number;
  incompleteRun: string | null;
  provisional: Address[];
  active: CleanupItem[];
  pending: CleanupItem[];
  retiring?: "prune" | "destroy";
  handoff?: Inventory["handoff"];
  outgoing?: Inventory["outgoing"];
}

function addressId(address: Address) {
  return JSON.stringify([address.model, address.key]);
}

const inventoryKey = "workflow/inventory";
const program = new Map<
  string,
  {
    run: (scope: WorkflowScope, input: unknown) => Promise<object>;
    adoptFrom: ReadonlySet<string>;
  }
>();
const runInput = z.strictObject({
  runId: z.string().min(1),
  input: z.unknown(),
});
const generationInput = z.strictObject({ generation: z.int().nonnegative() });
const destroyInput = generationInput.extend({ confirm: z.string() });
const handoffInput = generationInput.extend({
  model: z.string().min(1),
  key: z.string().min(1),
  reason: z.string().trim().min(1).max(500),
});
const ownerTransferInput = TransferInput.extend({
  model: z.string().min(1),
  key: z.string().min(1),
});

function call<Input, Result>(
  ctx: restate.ObjectContext,
  address: Address,
  method: string,
  parameter: Input,
) {
  return ctx.genericCall<Input, Result>({
    service: address.model,
    key: address.key,
    method,
    parameter,
    inputSerde: restate.serde.json,
    outputSerde: restate.serde.json,
  });
}

function presentation(entry: Declaration): CleanupItem {
  const { claim, model, key } = entry;
  const reason = claim.protected
    ? "resource is protected"
    : claim.phase === "overridden"
      ? "owner must reconcile an audited override"
      : claim.binding === "unknown" || claim.phase !== "reconciled"
        ? "owner must reconcile and verify the resource binding"
        : null;
  return {
    model,
    key,
    target: claim.target,
    version: claim.version,
    action: claim.binding === "external" ? "forget" : "destroy",
    ...(reason !== null && { blocked: reason }),
  };
}

function report(owner: string, state: Inventory): WorkflowOwnerStatus {
  return {
    owner,
    generation: state.generation,
    incompleteRun: state.incompleteRun,
    provisional: state.attempted,
    ...(state.handoff && { handoff: state.handoff }),
    ...(state.outgoing && { outgoing: state.outgoing }),
    ...(state.retiring && { retiring: state.retiring }),
    active: state.active.map(presentation),
    pending: state.pending.map(presentation),
  };
}

async function readInventory(
  ctx: restate.ObjectSharedContext,
): Promise<Inventory> {
  const inventory = await ctx.get<Inventory>(inventoryKey);
  if (!inventory)
    throw new restate.TerminalError(`unknown workflow owner: ${ctx.key}`);
  return inventory;
}

async function settleTransfer(
  ctx: restate.ObjectContext,
  state: Inventory,
  outgoing: NonNullable<Inventory["outgoing"]>,
) {
  const { model, key, ...request } = outgoing;
  let claim: ClaimStatus;
  try {
    claim = await call<TransferRequest, ClaimStatus>(
      ctx,
      { model, key },
      "transferManaged",
      request,
    );
  } catch (error) {
    if (
      error instanceof restate.TerminalError &&
      !(error instanceof restate.CancelledError)
    ) {
      delete state.outgoing;
      ctx.set(inventoryKey, state);
    }
    throw error;
  }
  if (
    claim.owner !== request.to ||
    claim.target !== request.target ||
    claim.version !== request.version + 1
  ) {
    throw new restate.TerminalError(
      "model returned a mismatched transfer receipt",
    );
  }
  const keep = (entry: Declaration) =>
    entry.model !== model || entry.key !== key;
  state.active = state.active.filter(keep);
  state.pending = state.pending.filter(keep);
  state.generation++;
  delete state.outgoing;
  ctx.set(inventoryKey, state);
  return claim;
}

async function transferOut(ctx: restate.ObjectContext, input: unknown) {
  const parsed = ownerTransferInput.safeParse(input);
  if (
    !parsed.success ||
    parsed.data.owner !== ctx.key ||
    !program.get(parsed.data.to)?.adoptFrom.has(ctx.key)
  ) {
    throw new restate.TerminalError(
      "workflow transfer is not authorized by adoptFrom",
    );
  }
  const request = parsed.data;
  const state = await readInventory(ctx);
  if (state.outgoing) {
    const pending = state.outgoing;
    if (
      pending.model === request.model &&
      pending.key === request.key &&
      pending.target === request.target &&
      pending.version === request.version &&
      pending.to === request.to
    ) {
      return await settleTransfer(ctx, state, pending);
    }
    throw new restate.TerminalError(
      "reconcile the source workflow's interrupted transfer first",
    );
  }
  if (state.incompleteRun !== null || state.retiring || state.handoff) {
    throw new restate.TerminalError(
      "reconcile the source workflow before transferring its claim",
    );
  }
  const entry = [...state.active, ...state.pending].find(
    (item) => item.model === request.model && item.key === request.key,
  );
  if (
    !entry ||
    entry.claim.owner !== ctx.key ||
    entry.claim.version !== request.version ||
    entry.claim.target !== request.target
  ) {
    throw new restate.TerminalError(
      "source workflow inventory no longer matches the requested claim",
    );
  }
  state.outgoing = request;
  state.generation++;
  ctx.set(inventoryKey, state);
  return await settleTransfer(ctx, state, request);
}

async function runOwned(ctx: restate.ObjectContext, input: unknown) {
  const execution = runInput.safeParse(input);
  if (!execution.success)
    throw new restate.TerminalError("invalid workflow run input");
  const definition = program.get(ctx.key);
  if (!definition)
    throw new restate.TerminalError(`unknown workflow: ${ctx.key}`);
  const previous = await ctx.get<Inventory>(inventoryKey);
  if (previous?.outgoing)
    await settleTransfer(ctx, previous, previous.outgoing);
  if (previous?.handoff)
    throw new restate.TerminalError(
      "resume the interrupted workflow forget before applying",
    );
  if (previous?.retiring) {
    throw new restate.TerminalError(
      `resume workflow ${previous.retiring} before applying`,
    );
  }
  const state: Inventory = {
    active: previous?.active ?? [],
    pending: previous?.pending ?? [],
    attempted: previous?.attempted ?? [],
    generation: (previous?.generation ?? 0) + 1,
    incompleteRun: execution.data.runId,
  };
  ctx.set(inventoryKey, state);

  const attempted = new Map(
    state.attempted.map((address) => [addressId(address), address]),
  );
  const tracked = new Map(
    [...state.pending, ...state.active].map((entry) => [
      addressId(entry),
      entry,
    ]),
  );
  const calls: Array<{
    address: Address;
    outcome: restate.RestatePromise<ManagedOutcome<unknown>>;
  }> = [];
  const scope: WorkflowScope = {
    apply<Name extends string, Handlers>(
      model: restate.VirtualObjectDefinition<Name, Handlers>,
      key: string,
      desired: ApplyInput<NoInfer<Handlers>>,
    ) {
      const address = { model: model.name, key };
      const id = addressId(address);
      if (!attempted.has(id)) {
        attempted.set(id, address);
        state.attempted = [...attempted.values()];
        ctx.set(inventoryKey, state);
      }
      const request: ResourceApplyRequest = {
        ...address,
        owner: ctx.key,
        input: desired,
        previouslyTracked: tracked.has(id),
      };
      const outcome = call<
        ResourceApplyRequest,
        ManagedOutcome<ApplyResult<Handlers>>
      >(
        ctx,
        {
          model: "WorkflowDispatch",
          key: JSON.stringify([ctx.key, model.name, key]),
        },
        "apply",
        request,
      );
      calls.push({ address, outcome });
      return outcome.map((value, failure) => {
        if (failure) throw failure;
        return value!.result;
      });
    },
    call(model, key, method, ...args) {
      if (Object.hasOwn(lifecycle, method)) {
        throw new restate.TerminalError(
          `use the managed workflow lifecycle for ${method}`,
        );
      }
      return call(ctx, { model: model.name, key }, method, args[0] ?? null);
    },
    ssh: (profile) => sshTarget(ctx, profile),
  };

  let result;
  let settled;
  try {
    result = await definition.run(scope, execution.data.input);
  } finally {
    if (calls.length > 0)
      settled = await restate.RestatePromise.allSettled(
        calls.map(({ outcome }) => outcome),
      );
  }
  const applied = new Map<string, Declaration>();
  for (const [index, item] of (settled ?? []).entries()) {
    if (item.status === "rejected" || !item.value.converged) {
      return { ...result, ownership: report(ctx.key, state) };
    }
    const { address } = calls[index];
    applied.set(addressId(address), { ...address, claim: item.value.claim });
  }
  const active = [...applied.values()];
  const oldPending: Declaration[] = [];
  const newlyMissing: Declaration[] = [];
  // Reconcile interrupted attempts, including declarations that the new run
  // omits. A missing claim is safe to ignore only if it was never inventoried.
  const current = async (address: Address, known: boolean) => {
    const claim = await call<null, ClaimStatus | null>(
      ctx,
      address,
      "ownershipStatus",
      null,
    );
    if (claim?.owner === ctx.key) return { ...address, claim };
    if (known)
      throw new restate.TerminalError(
        `${address.model}/${address.key} lost its recorded claim`,
      );
    return null;
  };
  for (const entry of state.pending) {
    if (!applied.has(addressId(entry)))
      oldPending.push((await current(entry, true))!);
  }
  for (const entry of state.active) {
    if (!applied.has(addressId(entry)))
      newlyMissing.push((await current(entry, true))!);
  }
  for (const [id, address] of attempted) {
    if (applied.has(id) || tracked.has(id)) continue;
    const discovered = await current(address, false);
    if (discovered) newlyMissing.push(discovered);
  }
  const finished: Inventory = {
    generation: state.generation + 1,
    active,
    pending: [...oldPending, ...newlyMissing.reverse()],
    attempted: [],
    incompleteRun: null,
  };
  ctx.set(inventoryKey, finished);
  return { ...result, ownership: report(ctx.key, finished) };
}

async function retire(
  ctx: restate.ObjectContext,
  input: unknown,
  destroy: boolean,
) {
  const parsed = (destroy ? destroyInput : generationInput).safeParse(input);
  if (!parsed.success)
    throw new restate.TerminalError(
      "an exact inventory generation is required",
    );
  if (
    destroy &&
    (!("confirm" in parsed.data) || parsed.data.confirm !== ctx.key)
  ) {
    throw new restate.TerminalError(
      "confirm must exactly match the workflow owner",
    );
  }
  const state = await readInventory(ctx);
  if (state.handoff)
    throw new restate.TerminalError(
      "resume the interrupted workflow forget before cleanup",
    );
  if (parsed.data.generation !== state.generation)
    throw new restate.TerminalError("stale workflow generation");
  if (state.outgoing)
    throw new restate.TerminalError(
      "reconcile the interrupted transfer before cleanup",
    );
  if (state.incompleteRun !== null)
    throw new restate.TerminalError(
      "reconcile the incomplete workflow run before cleanup",
    );
  if (state.retiring === "destroy" && !destroy) {
    throw new restate.TerminalError("resume workflow destroy, not prune");
  }
  const completed: Array<
    CleanupItem & { outcome: "removed" | "alreadyAbsent" | "forgotten" }
  > = [];
  let stopped: { entry: CleanupItem; reason: string } | undefined;
  while (state.pending.length > 0 || (destroy && state.active.length > 0)) {
    const pending = state.pending.length > 0;
    const entry = pending ? state.pending[0] : state.active.at(-1)!;
    const item = presentation(entry);
    if (item.blocked !== undefined) {
      stopped = { entry: item, reason: item.blocked };
      break;
    }
    const { target, version } = entry.claim;
    const request = { owner: ctx.key, target, version };
    if (!state.retiring) {
      state.retiring = destroy ? "destroy" : "prune";
      ctx.set(inventoryKey, state);
    }
    try {
      const response = await call<
        typeof request,
        DestroyReceipt | ForgetReceipt
      >(
        ctx,
        entry,
        item.action === "forget" ? "forgetManaged" : "destroyManaged",
        request,
      );
      if (response.outcome === "blocked") {
        delete state.retiring;
        ctx.set(inventoryKey, state);
        stopped = { entry: item, reason: response.reason };
        break;
      }
      if (
        response.action !== item.action ||
        response.owner !== ctx.key ||
        response.target !== target ||
        response.version !== version ||
        (item.action === "forget"
          ? response.outcome !== "forgotten"
          : response.outcome !== "removed" &&
            response.outcome !== "alreadyAbsent")
      ) {
        throw new Error("model returned a mismatched retirement receipt");
      }
      completed.push({ ...item, outcome: response.outcome });
      if (pending) state.pending = state.pending.slice(1);
      else state.active = state.active.slice(0, -1);
      delete state.retiring;
      state.generation++;
      ctx.set(inventoryKey, state);
    } catch (error) {
      if (error instanceof restate.CancelledError) throw error;
      // A handled provider failure retains the claim and stops this run.
      // An interruption before this checkpoint leaves the marker for retry.
      delete state.retiring;
      ctx.set(inventoryKey, state);
      stopped = { entry: item, reason: modelErrorMessage(error) };
      break;
    }
  }
  return { ...report(ctx.key, state), completed, ...(stopped && { stopped }) };
}

async function forget(ctx: restate.ObjectContext, input: unknown) {
  const parsed = handoffInput.safeParse(input);
  if (!parsed.success)
    throw new restate.TerminalError(
      "workflow forget requires a model, key, generation and audit reason",
    );
  const { generation, model, key, reason } = parsed.data;
  const state = await readInventory(ctx);
  if (generation !== state.generation)
    throw new restate.TerminalError("stale workflow generation");
  if (state.incompleteRun !== null || state.retiring || state.outgoing) {
    throw new restate.TerminalError(
      "reconcile the interrupted workflow operation before forgetting a resource",
    );
  }
  if (
    state.handoff &&
    (state.handoff.model !== model ||
      state.handoff.key !== key ||
      state.handoff.reason !== reason)
  ) {
    throw new restate.TerminalError(
      "resume the same interrupted workflow forget",
    );
  }
  const matches = (entry: Declaration) =>
    entry.model === model && entry.key === key;
  const entry = state.pending.find(matches) ?? state.active.find(matches);
  if (!entry)
    throw new restate.TerminalError(
      "resource is not in this workflow's inventory",
    );
  const { target, version } = entry.claim;
  const request = { owner: ctx.key, target, version, reason };
  if (!state.handoff) {
    state.handoff = { model, key, reason };
    ctx.set(inventoryKey, state);
  }
  let receipt: HandoffReceipt;
  try {
    receipt = await call<typeof request, HandoffReceipt>(
      ctx,
      entry,
      "handoffManaged",
      request,
    );
  } catch (error) {
    if (
      error instanceof restate.TerminalError &&
      !(error instanceof restate.CancelledError)
    ) {
      delete state.handoff;
      ctx.set(inventoryKey, state);
    }
    throw error;
  }
  if (receipt.outcome !== "blocked") {
    if (
      receipt.action !== "handoff" ||
      receipt.outcome !== "forgotten" ||
      receipt.owner !== ctx.key ||
      receipt.target !== target ||
      receipt.version !== version ||
      receipt.reason !== reason
    ) {
      throw new restate.TerminalError(
        "model returned a mismatched handoff receipt",
      );
    }
    state.active = state.active.filter((item) => !matches(item));
    state.pending = state.pending.filter((item) => !matches(item));
    state.generation++;
  }
  delete state.handoff;
  ctx.set(inventoryKey, state);
  return {
    ...report(ctx.key, state),
    handoffResult: { model, key, ...receipt },
  };
}

export const workflowOwner = restate.object({
  name: "WorkflowOwner",
  handlers: {
    run: restate.handlers.object.exclusive({ ingressPrivate: true }, runOwned),
    transferOut: restate.handlers.object.exclusive(
      { ingressPrivate: true },
      transferOut,
    ),
    status: restate.handlers.object.shared(
      async (ctx: restate.ObjectSharedContext) =>
        report(ctx.key, await readInventory(ctx)),
    ),
    prune: (ctx: restate.ObjectContext, input: unknown) =>
      retire(ctx, input, false),
    destroy: (ctx: restate.ObjectContext, input: unknown) =>
      retire(ctx, input, true),
    forget,
  },
});

async function applyResource(
  ctx: restate.ObjectContext,
  request: ResourceApplyRequest,
) {
  const { owner, model, key, input, previouslyTracked } = request;
  const address = { model, key };
  let before = await call<null, ClaimStatus | null>(
    ctx,
    address,
    "ownershipStatus",
    null,
  );
  if (before && before.owner !== owner) {
    if (!program.get(owner)?.adoptFrom.has(before.owner)) {
      throw new restate.TerminalError(
        `${model}/${key} is claimed by ${before.owner}`,
      );
    }
    const target = await call<unknown, string>(
      ctx,
      address,
      "resolveManagedTarget",
      input,
    );
    if (target !== before.target)
      throw new restate.TerminalError(
        "resource target does not match its recorded target",
      );
    before = await call<Address & TransferRequest, ClaimStatus>(
      ctx,
      { model: "WorkflowOwner", key: before.owner },
      "transferOut",
      {
        ...address,
        owner: before.owner,
        to: owner,
        target,
        version: before.version,
      },
    );
  }
  if (!before && previouslyTracked)
    throw new restate.TerminalError(`${model}/${key} lost its recorded claim`);
  return await call<unknown, ManagedOutcome<unknown>>(
    ctx,
    address,
    "applyManaged",
    {
      owner,
      expectedVersion: before?.version ?? null,
      input,
    },
  );
}

// Acquire this before entering a destination owner; only runs that can call
// another owner need it. This prevents A→B and B→A from deadlocking.
export const workflowDispatch = restate.object({
  name: "WorkflowDispatch",
  options: { ingressPrivate: true },
  handlers: {
    apply: applyResource,
    run: async (
      ctx: restate.ObjectContext,
      input: { owner: string; runId: string; input: unknown },
    ): Promise<object> =>
      await ctx
        .objectClient(workflowOwner, input.owner)
        .run({ runId: input.runId, input: input.input }),
  },
});

/** The public single-use workflow delegates work to a serial, stable owner. */
export function defineWorkflow<
  const Name extends string,
  Input,
  Result extends object,
>({
  name,
  run,
  adoptFrom = [],
}: {
  name: Name;
  run: (scope: WorkflowScope, input: Input) => Promise<Result>;
  adoptFrom?: readonly string[];
}) {
  if (program.has(name)) throw new Error(`duplicate managed workflow: ${name}`);
  const sources = new Set(adoptFrom);
  if (sources.has(name))
    throw new Error("adoptFrom cannot name the workflow itself");
  program.set(name, {
    run: (scope, input) => run(scope, input as Input),
    adoptFrom: sources,
  });
  return restate.workflow({
    name,
    handlers: {
      run: async (ctx: restate.WorkflowContext, input: Input) => {
        const request = { runId: ctx.key, input };
        const outcome = sources.size
          ? await ctx
              .objectClient(workflowDispatch, "transfer")
              .run({ ...request, owner: name })
          : await ctx.objectClient(workflowOwner, name).run(request);
        return outcome as Result & { ownership: WorkflowOwnerStatus };
      },
    },
  });
}
