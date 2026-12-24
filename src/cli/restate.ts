import * as z from "zod";

export const InvocationRowSchema = z.object({
  id: z.string(),
  target: z.string(),
  status: z.string(),
  created_at: z.union([z.string(), z.number()]).nullable().optional(),
  completion_result: z.string().nullable().optional(),
  last_failure: z.string().nullable().optional(),
});

export const InvocationDetailSchema = InvocationRowSchema.extend({
  modified_at: z.union([z.string(), z.number()]).nullable().optional(),
  completed_at: z.union([z.string(), z.number()]).nullable().optional(),
});

const QueryResultSchema = z.object({ rows: z.array(z.unknown()) });
const ErrorBodySchema = z.object({ message: z.string() });

export type InvocationRow = z.infer<typeof InvocationRowSchema>;
export type InvocationDetail = z.infer<typeof InvocationDetailSchema>;

export async function invoke(
  fetcher: typeof fetch,
  baseUrl: string,
  mode: "call" | "send",
  target: [string, string, string],
  input: unknown,
): Promise<unknown> {
  const targetPath = target.map(encodeURIComponent).join("/");
  return requestJson(
    fetcher,
    appendPath(baseUrl, `/restate/${mode}/${targetPath}`),
    {
      method: "POST",
      body: input,
      operation: `invoking ${target[0]}/${target[1]}/${target[2]}`,
    },
  );
}

export async function requestJson(
  fetcher: typeof fetch,
  url: string,
  request: {
    method: "POST" | "PATCH";
    body?: unknown;
    operation: string;
    headers?: Record<string, string>;
  },
): Promise<unknown> {
  const hasBody = request.body !== undefined;
  const response = await fetcher(url, {
    method: request.method,
    headers: {
      ...(hasBody ? { "content-type": "application/json" } : {}),
      ...request.headers,
    },
    body: hasBody ? JSON.stringify(request.body) : undefined,
  });
  const text = await response.text();
  const result = parseResponseBody(text);
  if (!response.ok) {
    const source = response.headers.get("x-restate-error-source");
    const sourceText = source === null ? "" : ` (${source})`;
    const detail =
      text.length === 0 ? response.statusText : errorDetail(result);
    throw new Error(
      `${request.operation} failed: HTTP ${response.status}${sourceText}: ${detail}`,
    );
  }
  return result;
}

export async function listRuns(
  fetcher: typeof fetch,
  adminUrl: string,
  filters: {
    all: boolean;
    service?: string;
    key?: string;
    status?: string;
    limit: number;
  },
): Promise<InvocationRow[]> {
  const clauses: string[] = [];
  if (filters.service !== undefined) {
    clauses.push(`target_service_name = ${sqlLiteral(filters.service)}`);
  }
  if (filters.key !== undefined) {
    clauses.push(`target_service_key = ${sqlLiteral(filters.key)}`);
  }
  if (filters.status !== undefined) {
    clauses.push(`status = ${sqlLiteral(filters.status)}`);
  } else if (!filters.all) {
    clauses.push("status <> 'completed'");
  }
  const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`;
  const rows = await queryRows(
    fetcher,
    adminUrl,
    `SELECT id, target, status, created_at, completion_result, last_failure FROM sys_invocation${where} ORDER BY created_at DESC LIMIT ${filters.limit}`,
  );
  return rows.map((row) => InvocationRowSchema.parse(row));
}

export async function queryRows(
  fetcher: typeof fetch,
  adminUrl: string,
  query: string,
): Promise<unknown[]> {
  const result = await requestJson(fetcher, appendPath(adminUrl, "/query"), {
    method: "POST",
    body: { query },
    operation: "querying Restate invocation state",
    headers: { accept: "application/json" },
  });
  return QueryResultSchema.parse(result).rows;
}

export function appendPath(baseUrl: string, path: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`URL must use HTTP or HTTPS: '${baseUrl}'`);
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function parseResponseBody(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function errorDetail(value: unknown): string {
  if (typeof value === "string") return value;
  const parsed = ErrorBodySchema.safeParse(value);
  if (parsed.success) return parsed.data.message;
  return JSON.stringify(value) ?? String(value);
}
