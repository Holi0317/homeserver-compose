import { createHash } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import type { ModelContext } from "../../runtime/model.ts";
import {
  findProjectByName,
  getProject,
  resolveUserId,
  looksLikeId,
  mgmt,
  withZitadelApi,
  type Json,
  type ZitadelApi,
  type ZitadelTarget,
} from "./api.ts";

export const providerId = z.string().min(1);

function apiEndpoint(value: string): URL {
  const url = URL.parse(value);
  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new TerminalError(
      "Zitadel API URL must be an HTTP(S) endpoint without credentials, a query, or a fragment",
    );
  }
  return url;
}

export async function resolveZitadelScope<Spec extends ZitadelTarget>(
  ctx: ModelContext,
  spec: Spec,
): Promise<Spec & { orgId: string }> {
  const url = apiEndpoint(spec.apiUrl);
  const apiUrl = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  if (spec.orgId !== undefined) return { ...spec, apiUrl, orgId: spec.orgId };
  // The organization of a credential is not encoded in its logical secret reference.
  const orgId = await withZitadelApi(
    ctx,
    { ...spec, apiUrl },
    readOrganization,
  );
  return { ...spec, apiUrl, orgId };
}

export function zitadelTarget(
  spec: ZitadelTarget & { orgId: string },
  ...selector: string[]
): string {
  const url = apiEndpoint(spec.apiUrl);
  // A selector may contain a user's login; do not expose it in public claim metadata.
  const scope = createHash("sha256")
    .update(JSON.stringify([url.pathname, spec.orgId, selector]))
    .digest("hex");
  return `${url.origin}#${scope}`;
}

function asObject(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function details(value: Json): Json | undefined {
  return asObject(value.details);
}

export function requireOrg(value: Json, orgId: string, kind: string): void {
  if (details(value)?.resourceOwner !== orgId) {
    throw new TerminalError(
      `Zitadel ${kind} is not verified in the selected organization`,
    );
  }
}

export function requireId(value: unknown, kind: string): string {
  const parsed = providerId.safeParse(value);
  if (!parsed.success)
    throw new TerminalError(`Zitadel ${kind} has no exact provider ID`);
  return parsed.data;
}

async function readOrganization(api: ZitadelApi): Promise<string> {
  const { body } = await api.call({ method: "GET", path: mgmt("/orgs/me") });
  return requireId(asObject(body.org)?.id, "organization");
}

export async function verifyOrganization(
  api: ZitadelApi,
  orgId: string,
): Promise<void> {
  if ((await readOrganization(api)) !== orgId) {
    throw new TerminalError("Zitadel API resolved a different organization");
  }
}

export function requireIncarnation(matches: boolean, kind: string): void {
  if (!matches)
    throw new TerminalError(
      `Zitadel ${kind} incarnation changed or is no longer verifiable`,
    );
}

export async function managedProjectId(
  api: ZitadelApi,
  reference: string,
  orgId: string,
): Promise<string> {
  const byId = looksLikeId(reference);
  const found = byId ? null : await findProjectByName(api, reference, true);
  if (!byId && found === null) {
    throw new TerminalError(
      "Zitadel project does not exist in the selected organization; apply it first",
    );
  }
  const id = byId ? reference : requireId(found?.id, "project");
  const project = await getProject(api, id);
  requireIncarnation(
    project.id === id && (byId || project.name === reference),
    "project",
  );
  requireOrg(project, orgId, "project");
  return id;
}

export async function managedUserId(
  api: ZitadelApi,
  reference: string,
): Promise<string> {
  const id = requireId(await resolveUserId(api, reference, true), "user");
  const { body } = await api.call({
    method: "GET",
    path: mgmt(`/users/${encodeURIComponent(id)}`),
  });
  const user = asObject(body.user);
  requireIncarnation(
    user?.id === id && (looksLikeId(reference) || user.userName === reference),
    "user",
  );
  return id;
}

export function creationDate(value: Json): string | undefined {
  const parsed = z.iso.datetime().safeParse(details(value)?.creationDate);
  return parsed.success ? parsed.data : undefined;
}

// Creation evidence is internal to a single apply and its refresh; keep the
// existing JSON results consumed by standalone callers unchanged.
const created = Symbol("zitadel creation evidence");

export async function withZitadelApply<Result extends object>(
  ctx: ModelContext,
  spec: ZitadelTarget & { orgId: string },
  managed: boolean,
  consume: (api: ZitadelApi) => Promise<Result & { creation?: unknown }>,
): Promise<Result> {
  const { creation, ...result } = await withZitadelApi(
    ctx,
    spec,
    async (api) => {
      if (managed) await verifyOrganization(api, spec.orgId);
      return consume(api);
    },
  );
  if (creation !== undefined)
    Object.defineProperty(result, created, { value: creation });
  return result as Result;
}

export function verifiedBinding<Schema extends z.ZodType>(
  schema: Schema,
  applied: object,
  previous: { kind: string },
  matches: (proof: z.output<Schema>) => boolean,
): { kind: "owned"; destroySpec: z.output<Schema> } | { kind: "unknown" } {
  const proof = schema.safeParse(
    previous.kind === "owned" && "destroySpec" in previous
      ? previous.destroySpec
      : created in applied
        ? applied[created]
        : undefined,
  );
  return proof.success && matches(proof.data)
    ? { kind: "owned", destroySpec: proof.data }
    : { kind: "unknown" };
}

export const unreviewedZitadelCleanup = () => ({
  outcome: "blocked" as const,
  reason: "managed Zitadel cleanup requires a reviewed allowDestroy policy",
});
