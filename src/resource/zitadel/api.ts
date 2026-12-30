import { createPrivateKey, sign } from "node:crypto";
import { TerminalError } from "@restatedev/restate-sdk";
import * as z from "zod";
import type { ModelContext } from "../../runtime/model.ts";
import { withSecret } from "../../secrets/restate.ts";
import { SecretRefSchema } from "../../secrets/store.ts";

const DEFAULT_TOKEN_SCOPE =
  "openid profile urn:zitadel:iam:org:project:id:zitadel:aud";

/** Shared connection settings. Only the logical reference is journaled. */
export const ZitadelTargetSchema = z.strictObject({
  apiUrl: z.string().min(1),
  secretRef: SecretRefSchema,
  orgId: z.string().min(1).optional(),
  httpTimeoutMs: z.number().int().positive().default(30000),
  tokenScope: z.string().min(1).default(DEFAULT_TOKEN_SCOPE),
});

export type ZitadelTarget = z.input<typeof ZitadelTargetSchema>;
export type ResolvedZitadelTarget = z.output<typeof ZitadelTargetSchema>;
export type Json = Record<string, unknown>;

export interface ZitadelApiCall {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  body?: Json;
}

export interface ZitadelApiResult {
  status: number;
  body: Json;
}

export interface ZitadelApi {
  call(call: ZitadelApiCall): Promise<ZitadelApiResult>;
}

/** HTTP failure with a sanitized message and only non-secret response metadata. */
export class ZitadelApiError extends Error {
  public constructor(
    public readonly status: number,
    public readonly noChanges: boolean,
    method: string,
    path: string,
  ) {
    super(`Zitadel API ${method} ${path} failed with HTTP ${status}`);
    this.name = "ZitadelApiError";
  }
}

interface MachineKey {
  keyId: string;
  key: string;
  subject: string;
}

function parseMachineKey(raw: string): MachineKey {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error("Zitadel service key is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Zitadel service key must be a JSON object");
  }
  const key = value as Json;
  const subject =
    typeof key.userId === "string"
      ? key.userId
      : typeof key.clientId === "string"
        ? key.clientId
        : undefined;
  if (
    typeof key.keyId !== "string" ||
    typeof key.key !== "string" ||
    subject === undefined
  ) {
    throw new Error(
      "Zitadel service key is missing keyId, key, or userId/clientId",
    );
  }
  return { keyId: key.keyId, key: key.key, subject };
}

function baseUrl(target: ZitadelTarget): string {
  return target.apiUrl.replace(/\/+$/, "");
}

function assertion(key: MachineKey, apiUrl: string): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "RS256", kid: key.keyId, typ: "JWT" });
  const payload = encode({
    iss: key.subject,
    sub: key.subject,
    aud: apiUrl.replace(/\/+$/, ""),
    iat: now,
    exp: now + 3600,
  });
  const input = `${header}.${payload}`;
  try {
    const privateKey = createPrivateKey(key.key);
    const signature = sign("RSA-SHA256", Buffer.from(input), privateKey);
    return `${input}.${signature.toString("base64url")}`;
  } catch {
    throw new Error("Could not sign the Zitadel service assertion");
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch {
    // Fetch errors can carry request metadata. Do not propagate it into the
    // durable journal because the request contains bearer credentials.
    throw new Error("Zitadel HTTP request failed");
  } finally {
    clearTimeout(timeout);
  }
}

function jsonBody(text: string): Json {
  if (text === "") return {};
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Json)
      : {};
  } catch {
    return {};
  }
}

async function accessToken(
  target: ZitadelTarget,
  key: MachineKey,
): Promise<string> {
  const response = await fetchWithTimeout(
    `${baseUrl(target)}/oauth/v2/token`,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        scope: target.tokenScope ?? DEFAULT_TOKEN_SCOPE,
        assertion: assertion(key, target.apiUrl),
      }).toString(),
    },
    target.httpTimeoutMs ?? 30000,
  );
  const text = await response.text();
  if (response.status >= 400) {
    // Token endpoint responses can echo sensitive material; status is enough.
    throw new Error(
      `Zitadel token exchange failed with HTTP ${response.status}`,
    );
  }
  const body = jsonBody(text);
  if (typeof body.access_token !== "string" || body.access_token === "") {
    throw new Error("Zitadel token exchange returned no access token");
  }
  return body.access_token;
}

/**
 * Resolve the machine key and perform an entire authenticated API session in
 * one Restate run. The callback must return only sanitized observations.
 */
export async function withZitadelApi<T>(
  ctx: ModelContext,
  target: ZitadelTarget,
  consume: (api: ZitadelApi) => Promise<T>,
): Promise<T> {
  return await withSecret(ctx, target.secretRef, async (rawKey) => {
    const key = parseMachineKey(rawKey);
    let tokenPromise: Promise<string> | undefined;
    const getToken = () => (tokenPromise ??= accessToken(target, key));
    return await consume({
      async call(call) {
        const token = await getToken();
        const headers: Record<string, string> = {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        };
        if (target.orgId !== undefined) {
          headers["x-zitadel-orgid"] = target.orgId;
        }
        let body: string | undefined;
        if (call.body !== undefined) {
          headers["content-type"] = "application/json";
          body = JSON.stringify(call.body);
        }
        const response = await fetchWithTimeout(
          `${baseUrl(target)}${call.path}`,
          { method: call.method, headers, body },
          target.httpTimeoutMs ?? 30000,
        );
        const text = await response.text();
        const parsed = jsonBody(text);
        if (response.status >= 400) {
          const message =
            typeof parsed.message === "string" ? parsed.message : text;
          throw new ZitadelApiError(
            response.status,
            /no changes/i.test(message),
            call.method,
            call.path,
          );
        }
        return { status: response.status, body: parsed };
      },
    });
  });
}

export function mgmt(path: string): string {
  return `/management/v1${path}`;
}

export function asArray(value: unknown): Json[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Json =>
          typeof entry === "object" && entry !== null && !Array.isArray(entry),
      )
    : [];
}

export function friendlyState(value: unknown): string {
  if (typeof value !== "string" || value === "") return "unknown";
  return value.split("_").at(-1)?.toLowerCase() ?? "unknown";
}

export function looksLikeId(value: string): boolean {
  return /^[0-9]+$/.test(value);
}

function selectMatch(
  result: ZitadelApiResult,
  matches: (entry: Json) => boolean,
  unique: boolean,
): Json | null {
  let match: Json | null = null;
  for (const entry of asArray(result.body.result)) {
    if (!matches(entry)) continue;
    if (!unique) return entry;
    if (match !== null) {
      throw new TerminalError("Zitadel lookup returned multiple exact matches");
    }
    match = entry;
  }
  return match;
}

export async function findProjectByName(
  api: ZitadelApi,
  name: string,
  unique = false,
): Promise<Json | null> {
  const result = await api.call({
    method: "POST",
    path: mgmt("/projects/_search"),
    body: {
      queries: [{ nameQuery: { name, method: "TEXT_QUERY_METHOD_EQUALS" } }],
    },
  });
  return selectMatch(result, (project) => project.name === name, unique);
}

export async function getProject(
  api: ZitadelApi,
  projectId: string,
): Promise<Json> {
  const result = await api.call({
    method: "GET",
    path: mgmt(`/projects/${encodeURIComponent(projectId)}`),
  });
  return typeof result.body.project === "object" &&
    result.body.project !== null &&
    !Array.isArray(result.body.project)
    ? (result.body.project as Json)
    : {};
}

export async function resolveProjectId(
  api: ZitadelApi,
  reference: string,
): Promise<string> {
  if (looksLikeId(reference)) return reference;
  const project = await findProjectByName(api, reference);
  if (typeof project?.id !== "string") {
    throw new Error(
      `Zitadel project ${JSON.stringify(reference)} does not exist; apply its project resource first`,
    );
  }
  return project.id;
}

export async function findRoleByKey(
  api: ZitadelApi,
  projectId: string,
  roleKey: string,
  unique = false,
): Promise<Json | null> {
  const result = await api.call({
    method: "POST",
    path: mgmt(`/projects/${encodeURIComponent(projectId)}/roles/_search`),
    body: {
      queries: [
        { keyQuery: { key: roleKey, method: "TEXT_QUERY_METHOD_EQUALS" } },
      ],
    },
  });
  return selectMatch(result, (role) => role.key === roleKey, unique);
}

export async function findAppByName(
  api: ZitadelApi,
  projectId: string,
  name: string,
  unique = false,
): Promise<Json | null> {
  const result = await api.call({
    method: "POST",
    path: mgmt(`/projects/${encodeURIComponent(projectId)}/apps/_search`),
    body: {
      queries: [{ nameQuery: { name, method: "TEXT_QUERY_METHOD_EQUALS" } }],
    },
  });
  return selectMatch(result, (app) => app.name === name, unique);
}

export async function getApp(
  api: ZitadelApi,
  projectId: string,
  appId: string,
): Promise<Json> {
  const result = await api.call({
    method: "GET",
    path: mgmt(
      `/projects/${encodeURIComponent(projectId)}/apps/${encodeURIComponent(appId)}`,
    ),
  });
  return typeof result.body.app === "object" &&
    result.body.app !== null &&
    !Array.isArray(result.body.app)
    ? (result.body.app as Json)
    : {};
}

export async function findUserByUsername(
  api: ZitadelApi,
  userName: string,
  unique = false,
): Promise<Json | null> {
  const result = await api.call({
    method: "POST",
    path: mgmt("/users/_search"),
    body: {
      queries: [
        {
          userNameQuery: {
            userName,
            method: "TEXT_QUERY_METHOD_EQUALS",
          },
        },
      ],
    },
  });
  return selectMatch(result, (user) => user.userName === userName, unique);
}

export async function resolveUserId(
  api: ZitadelApi,
  reference: string,
  unique = false,
): Promise<string> {
  if (looksLikeId(reference)) return reference;
  const user = await findUserByUsername(api, reference, unique);
  const id = user?.id ?? user?.userId;
  if (typeof id !== "string") {
    throw new Error(
      `Zitadel user ${JSON.stringify(reference)} does not exist; apply its user resource first`,
    );
  }
  return id;
}

export async function findGrant(
  api: ZitadelApi,
  userId: string,
  projectId: string,
  unique = false,
): Promise<Json | null> {
  const result = await api.call({
    method: "POST",
    path: mgmt("/users/grants/_search"),
    body: {
      queries: [{ userIdQuery: { userId } }, { projectIdQuery: { projectId } }],
    },
  });
  return selectMatch(
    result,
    (grant) => grant.userId === userId && grant.projectId === projectId,
    unique,
  );
}
