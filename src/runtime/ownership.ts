import {
  TerminalError,
  type ObjectContext,
  type ObjectSharedContext,
} from "@restatedev/restate-sdk";
import * as z from "zod";

const STATE_KEY = "resource/ownership";
const Version = z.int().positive();
const Owner = z.string().trim().min(1);

export const ManagedApplyInput = z.strictObject({
  owner: Owner,
  expectedVersion: Version.nullable(),
  input: z.unknown(),
});

export const RetirementInput = z.strictObject({
  owner: Owner,
  target: z.string().min(1),
  version: Version,
});

export const HandoffInput = RetirementInput.extend({
  reason: z.string().trim().min(1).max(500),
});

export const TransferInput = RetirementInput.extend({ to: Owner });
export type TransferRequest = z.output<typeof TransferInput>;

export const OverrideInput = RetirementInput.extend({
  // An audit reason, not a channel for credentials or command output.
  reason: z.string().trim().min(1).max(500),
  input: z.unknown(),
});

type RetirementRequest = z.output<typeof RetirementInput>;

export type DestroyResult =
  | { outcome: "removed" }
  | { outcome: "alreadyAbsent" }
  | { outcome: "blocked"; reason: string };

type CompletedDestroy = Exclude<DestroyResult, { outcome: "blocked" }>;
export type DestroyReceipt =
  | ({ action: "destroy" } & RetirementRequest & CompletedDestroy)
  | { outcome: "blocked"; reason: string };
export type ForgetReceipt =
  | ({ action: "forget"; outcome: "forgotten" } & RetirementRequest)
  | { outcome: "blocked"; reason: string };
export type HandoffReceipt =
  | ({
      action: "handoff";
      outcome: "forgotten";
      reason: string;
    } & RetirementRequest)
  | { outcome: "blocked"; reason: string };
type Receipt = Extract<
  DestroyReceipt | ForgetReceipt | HandoffReceipt,
  { action: string }
>;

/** Only produce an owned binding after verified creation or adoption. */
type Binding<Spec> =
  | { kind: "external" }
  | { kind: "unknown" }
  | { kind: "owned"; destroySpec: Spec };

export interface ModelOwnershipOptions<
  Spec,
  Applied,
  Refreshed,
  DestroySpec extends z.ZodType,
> {
  /** Safe, resolved identity of the deployment target; not a caller label. */
  target: (spec: Spec) => string;
  /** Schema for stored identity (must accept its own output). Use z.never() for assertions. */
  destroySpec: DestroySpec;
  /** Once recorded, a legacy protection cannot be lifted by a routine apply. */
  protect?: (spec: Spec) => boolean;
  /** The apply handler must also enforce create-only semantics at the write. */
  checkHandoffAbsent?: (ctx: ObjectContext, spec: Spec) => Promise<boolean>;
  /** Verify the bound incarnation before another apply may mutate it. */
  check?: (input: {
    ctx: ObjectContext;
    key: string;
    target: string;
    spec: Spec;
    destroySpec: z.output<DestroySpec>;
  }) => void | Promise<void>;
  bind: (input: {
    key: string;
    spec: Spec;
    applied: Applied;
    refreshed: Refreshed;
    previous: Binding<z.output<DestroySpec>>;
  }) => Binding<z.input<DestroySpec>>;
  /** Inspect the bound identity and policy, remove, then verify absence. */
  destroy?: (input: {
    ctx: ObjectContext;
    key: string;
    target: string;
    spec: z.output<DestroySpec>;
  }) => Promise<DestroyResult>;
}

interface Claim<Spec> {
  owner: string;
  phase: "provisional" | "reconciled" | "overridden";
  binding: Binding<Spec>;
  protected: boolean;
  lastOverride?: { version: number; reason: string };
}

interface Ownership<Spec> {
  target: string;
  version: number;
  claim: Claim<Spec> | null;
  handedOff?: true;
}

type Claimed<Spec> = Ownership<Spec> & { claim: Claim<Spec> };

export type ClaimStatus = RetirementRequest & {
  phase: Claim<unknown>["phase"];
  binding: Binding<unknown>["kind"];
  protected: boolean;
  lastOverride?: Claim<unknown>["lastOverride"];
};

function publicClaim({
  target,
  version,
  claim,
}: Claimed<unknown>): ClaimStatus {
  return {
    target,
    version,
    owner: claim.owner,
    phase: claim.phase,
    binding: claim.binding.kind,
    protected: claim.protected,
    ...(claim.lastOverride && { lastOverride: claim.lastOverride }),
  };
}

export function createModelOwnership<
  Spec,
  Applied,
  Refreshed,
  DestroySpec extends z.ZodType,
>(
  options: ModelOwnershipOptions<Spec, Applied, Refreshed, DestroySpec>,
  clearSnapshot: (ctx: ObjectContext) => void,
) {
  type Projected = z.output<DestroySpec>;
  const read = (ctx: ObjectSharedContext) =>
    ctx.get<Ownership<Projected>>(STATE_KEY);
  const write = (ctx: ObjectContext, state: Ownership<Projected>) =>
    ctx.set(STATE_KEY, state);

  function checkTarget(existing: Ownership<Projected> | null, target: string) {
    if (existing && existing.target !== target) {
      throw new TerminalError(
        "resource target does not match its recorded target",
      );
    }
  }

  function checkClaim(
    state: Ownership<Projected> | null,
    request: RetirementRequest,
  ): Claimed<Projected> {
    if (!state?.claim || state.claim.owner !== request.owner) {
      throw new TerminalError("resource is not claimed by this owner");
    }
    checkTarget(state, request.target);
    if (state.version !== request.version) {
      throw new TerminalError("stale resource version");
    }
    return { ...state, claim: state.claim };
  }

  async function checkBinding(
    ctx: ObjectContext,
    spec: Spec,
    state: Claimed<Projected>,
  ) {
    const { binding } = state.claim;
    if (binding.kind === "owned") {
      if (!options.check)
        throw new TerminalError(
          "model cannot verify the owned binding before apply",
        );
      const projection = options.destroySpec.safeParse(binding.destroySpec);
      if (!projection.success) {
        throw new TerminalError("stored resource binding needs review");
      }
      await options.check({
        ctx,
        key: ctx.key,
        target: state.target,
        spec,
        destroySpec: projection.data,
      });
      return projection.data;
    }
  }

  async function standalone(ctx: ObjectContext, spec: Spec) {
    const existing = await read(ctx);
    if (existing?.claim) {
      throw new TerminalError(`resource is claimed by ${existing.claim.owner}`);
    }
    const target = options.target(spec);
    checkTarget(existing, target);
    if (!existing) write(ctx, { target, version: 0, claim: null });
  }

  async function start(
    ctx: ObjectContext,
    spec: Spec,
    { owner, expectedVersion }: z.output<typeof ManagedApplyInput>,
  ) {
    const target = options.target(spec);
    const existing = await read(ctx);
    checkTarget(existing, target);
    if (existing?.claim && existing.claim.owner !== owner) {
      throw new TerminalError(`resource is claimed by ${existing.claim.owner}`);
    }
    if (expectedVersion !== (existing?.claim ? existing.version : null)) {
      throw new TerminalError("stale resource version");
    }
    if (
      existing?.handedOff &&
      !(
        options.checkHandoffAbsent &&
        (await options.checkHandoffAbsent(ctx, spec))
      )
    ) {
      throw new TerminalError(
        "resource was handed off; absence must be verified before claiming it again",
      );
    }
    const state: Claimed<Projected> = {
      target,
      version: (existing?.version ?? 0) + 1,
      handedOff: existing?.handedOff,
      claim: {
        ...existing?.claim,
        owner,
        phase: "provisional",
        binding: existing?.claim?.binding ?? { kind: "unknown" },
        protected:
          existing?.claim?.protected === true ||
          options.protect?.(spec) === true,
      },
    };
    const managedBinding = await checkBinding(ctx, spec, state);
    write(ctx, state);
    return { state, managedBinding, createOnly: state.handedOff };
  }

  function reconcile(
    ctx: ObjectContext,
    state: Claimed<Projected>,
    spec: Spec,
    applied: Applied,
    refreshed: Refreshed,
    converged: boolean,
  ) {
    if (!converged) return publicClaim(state);
    const previous = state.claim.binding;
    const binding = options.bind({
      key: ctx.key,
      spec,
      applied,
      refreshed,
      previous,
    });
    let verified: Binding<Projected>;
    if (binding.kind === "owned") {
      if (!options.check)
        throw new TerminalError(
          "model cannot verify the owned binding before apply",
        );
      const parsed = options.destroySpec.safeParse(binding.destroySpec);
      if (!parsed.success)
        throw new TerminalError("model produced an invalid destroy spec");
      verified = { kind: "owned", destroySpec: parsed.data };
    } else if (binding.kind === "external" && previous.kind !== "owned") {
      verified = { kind: "external" };
    } else {
      // A later assertion or unverified apply cannot erase an owned binding.
      return publicClaim(state);
    }
    const reconciled: Claimed<Projected> = {
      ...state,
      claim: { ...state.claim, binding: verified, phase: "reconciled" },
    };
    if (verified.kind === "owned") delete reconciled.handedOff;
    write(ctx, reconciled);
    return publicClaim(reconciled);
  }

  async function override(
    ctx: ObjectContext,
    spec: Spec,
    request: z.output<typeof OverrideInput>,
  ) {
    const state = checkClaim(await read(ctx), request);
    checkTarget(state, options.target(spec));
    if (state.handedOff)
      throw new TerminalError(
        "reconcile the handed-off resource before overriding it",
      );
    const managedBinding = await checkBinding(ctx, spec, state);
    const version = state.version + 1;
    const overridden: Claimed<Projected> = {
      ...state,
      version,
      claim: {
        ...state.claim,
        phase: "overridden",
        lastOverride: { version, reason: request.reason },
      },
    };
    write(ctx, overridden);
    return { claim: publicClaim(overridden), managedBinding };
  }

  async function retire(
    ctx: ObjectContext,
    request: RetirementRequest,
    action: "destroy" | "forget" | "handoff",
    reason?: string,
  ): Promise<DestroyReceipt | ForgetReceipt | HandoffReceipt> {
    const receiptKey = `resource/retirement/${request.version}`;
    const receipt = await ctx.get<Receipt>(receiptKey);
    if (receipt) {
      if (
        receipt.action !== action ||
        receipt.owner !== request.owner ||
        receipt.target !== request.target ||
        (receipt.action === "handoff" && receipt.reason !== reason)
      ) {
        throw new TerminalError(
          "retirement receipt does not match this request",
        );
      }
      return receipt;
    }
    const state = checkClaim(await read(ctx), request);
    const { claim } = state;
    if (claim.protected !== false)
      return {
        outcome: "blocked",
        reason: "resource is protected; review its recorded protection",
      };
    if (claim.phase !== "reconciled") {
      return {
        outcome: "blocked",
        reason: "owner must reconcile and verify the resource binding",
      };
    }

    let completed: Receipt;
    if (action === "forget") {
      if (claim.binding.kind !== "external") {
        return {
          outcome: "blocked",
          reason:
            "only a verified external assertion can be forgotten by cleanup",
        };
      }
      completed = { ...request, action, outcome: "forgotten" };
    } else if (action === "handoff") {
      if (
        claim.binding.kind === "unknown" ||
        (claim.binding.kind === "owned" &&
          !options.destroySpec.safeParse(claim.binding.destroySpec).success)
      ) {
        return {
          outcome: "blocked",
          reason: "stored resource binding needs review",
        };
      }
      completed = { ...request, action, outcome: "forgotten", reason: reason! };
    } else {
      if (claim.binding.kind !== "owned" || !options.destroy) {
        return {
          outcome: "blocked",
          reason: "no verified owned removal is available",
        };
      }
      const projection = options.destroySpec.safeParse(
        claim.binding.destroySpec,
      );
      if (!projection.success) {
        return {
          outcome: "blocked",
          reason: "stored resource binding needs review",
        };
      }
      const result = await options.destroy({
        ctx,
        key: ctx.key,
        target: state.target,
        spec: projection.data,
      });
      if (result.outcome === "blocked") return result;
      if (result.outcome !== "removed" && result.outcome !== "alreadyAbsent") {
        throw new TerminalError("model did not verify removal");
      }
      completed = { ...request, action, outcome: result.outcome };
    }
    ctx.set(receiptKey, completed);
    write(ctx, {
      target: state.target,
      version: state.version,
      claim: null,
      ...(action === "handoff" &&
        claim.binding.kind === "owned" && { handedOff: true as const }),
    });
    clearSnapshot(ctx);
    return completed;
  }

  async function transfer(
    ctx: ObjectContext,
    request: TransferRequest,
  ): Promise<ClaimStatus> {
    const { owner, to, target, version } = request;
    if (owner === to)
      throw new TerminalError("transfer requires a different owner");
    const receiptKey = `resource/transfer/${version}`;
    const receipt = await ctx.get<{
      request: TransferRequest;
      claim: ClaimStatus;
    }>(receiptKey);
    if (receipt) {
      if (
        receipt.request.owner !== owner ||
        receipt.request.to !== to ||
        receipt.request.target !== target
      ) {
        throw new TerminalError("transfer receipt does not match this request");
      }
      return receipt.claim;
    }
    const state = checkClaim(await read(ctx), request);
    if (state.handedOff)
      throw new TerminalError(
        "reconcile the handed-off resource before transferring it",
      );
    const transferred: Claimed<Projected> = {
      ...state,
      version: version + 1,
      claim: { ...state.claim, owner: to },
    };
    const claim = publicClaim(transferred);
    ctx.set(receiptKey, { request, claim });
    write(ctx, transferred);
    return claim;
  }

  return {
    standalone,
    start,
    reconcile,
    override,
    target: options.target,
    transfer,
    destroy: (ctx: ObjectContext, request: RetirementRequest) =>
      retire(ctx, request, "destroy") as Promise<DestroyReceipt>,
    forget: (ctx: ObjectContext, request: RetirementRequest) =>
      retire(ctx, request, "forget") as Promise<ForgetReceipt>,
    handoff: (
      ctx: ObjectContext,
      { reason, ...request }: z.output<typeof HandoffInput>,
    ) => retire(ctx, request, "handoff", reason) as Promise<HandoffReceipt>,
    status: async (ctx: ObjectSharedContext) => {
      const state = await read(ctx);
      return state?.claim
        ? publicClaim({ ...state, claim: state.claim })
        : null;
    },
  };
}
