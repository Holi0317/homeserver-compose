import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import * as z from "zod";

const HELP = `Usage:
  pnpm lab model <service> <key> <handler> [--input <json> | --input-file <path>] [--send]
  pnpm lab workflow <name> <workflow-id> [handler] [--input <json> | --input-file <path>] [--send | --wait]
  pnpm lab runs [--all] [--service <name>] [--key <key>] [--status <status>] [--limit <count>] [--json]
  pnpm lab status <invocation-id> [--json]

Model handlers use request/response by default. Workflow run handlers are sent
asynchronously by default; use --wait to wait for completion. Other workflow
handlers use request/response by default. --send and --wait override those
defaults.

Inputs are JSON values. Prefer --input-file for multiline resource specs.
A model check handler is the read-only convergence check; the CLI does not
synthesize an apply plan.

Environment:
  LAB_INGRESS_URL  Restate ingress URL (default: http://127.0.0.1:8080)
  LAB_ADMIN_URL    Restate admin URL (default: http://127.0.0.1:9070)
`;

const INVOCATION_STATUSES = new Set([
  "scheduled",
  "pending",
  "ready",
  "running",
  "paused",
  "backing-off",
  "suspended",
  "completed",
]);

interface CliDependencies {
  fetch: typeof fetch;
  readFile: typeof readFile;
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const InvocationRowSchema = z.object({
  id: z.string(),
  target: z.string(),
  status: z.string(),
  created_at: z.union([z.string(), z.number()]).nullable().optional(),
  completion_result: z.string().nullable().optional(),
  last_failure: z.string().nullable().optional(),
});

const InvocationDetailSchema = InvocationRowSchema.extend({
  modified_at: z.union([z.string(), z.number()]).nullable().optional(),
  completed_at: z.union([z.string(), z.number()]).nullable().optional(),
});

const QueryResultSchema = z.object({ rows: z.array(z.unknown()) });
const ErrorBodySchema = z.object({ message: z.string() });

type InvocationRow = z.infer<typeof InvocationRowSchema>;
type InvocationDetail = z.infer<typeof InvocationDetailSchema>;

const defaultDependencies: CliDependencies = {
  fetch,
  readFile,
  env: process.env,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

const inputOptions = {
  input: { type: "string" },
  "input-file": { type: "string" },
} as const;

const ingressOption = { "ingress-url": { type: "string" } } as const;
const adminOption = { "admin-url": { type: "string" } } as const;
const jsonOption = { json: { type: "boolean" } } as const;

export async function runLabCli(
  argv: string[],
  overrides: Partial<CliDependencies> = {},
): Promise<number> {
  const dependencies = { ...defaultDependencies, ...overrides };
  if (
    argv.length === 0 ||
    argv[0] === "help" ||
    argv.includes("--help") ||
    argv.includes("-h")
  ) {
    dependencies.stdout(HELP);
    return 0;
  }

  const [command, ...args] = argv;
  try {
    switch (command) {
      case "model": {
        const parsed = parseArgs({
          args,
          options: {
            ...inputOptions,
            ...ingressOption,
            send: { type: "boolean" },
          },
          allowPositionals: true,
        });
        const [service, key, handler] = requirePositionals(
          parsed.positionals,
          3,
          "model <service> <key> <handler>",
        );
        const input = await readInput(parsed.values, dependencies);
        const ingressUrl =
          parsed.values["ingress-url"] ??
          dependencies.env.LAB_INGRESS_URL ??
          "http://127.0.0.1:8080";
        const result = await invoke(
          dependencies.fetch,
          ingressUrl,
          parsed.values.send ? "send" : "call",
          [service, key, handler],
          input,
        );
        printJson(dependencies.stdout, result);
        return 0;
      }
      case "workflow": {
        const parsed = parseArgs({
          args,
          options: {
            ...inputOptions,
            ...ingressOption,
            send: { type: "boolean" },
            wait: { type: "boolean" },
          },
          allowPositionals: true,
        });
        if (parsed.values.send && parsed.values.wait) {
          throw new Error("--send and --wait are mutually exclusive");
        }
        const [workflow, key, handler = "run"] = requirePositionals(
          parsed.positionals,
          [2, 3],
          "workflow <name> <workflow-id> [handler]",
        );
        const input = await readInput(parsed.values, dependencies);
        const ingressUrl =
          parsed.values["ingress-url"] ??
          dependencies.env.LAB_INGRESS_URL ??
          "http://127.0.0.1:8080";
        const send =
          parsed.values.send ?? (!parsed.values.wait && handler === "run");
        const result = await invoke(
          dependencies.fetch,
          ingressUrl,
          send ? "send" : "call",
          [workflow, key, handler],
          input,
        );
        printJson(dependencies.stdout, result);
        return 0;
      }
      case "runs": {
        const parsed = parseArgs({
          args,
          options: {
            ...adminOption,
            ...jsonOption,
            all: { type: "boolean" },
            service: { type: "string" },
            key: { type: "string" },
            status: { type: "string" },
            limit: { type: "string" },
          },
          allowPositionals: true,
        });
        requirePositionals(parsed.positionals, 0, "runs");
        const limit = parseLimit(parsed.values.limit);
        const status = parsed.values.status;
        if (status !== undefined && !INVOCATION_STATUSES.has(status)) {
          throw new Error(
            `invalid status '${status}'; expected one of ${[...INVOCATION_STATUSES].join(", ")}`,
          );
        }
        const adminUrl =
          parsed.values["admin-url"] ??
          dependencies.env.LAB_ADMIN_URL ??
          "http://127.0.0.1:9070";
        const rows = await listRuns(dependencies.fetch, adminUrl, {
          all: parsed.values.all ?? false,
          service: parsed.values.service,
          key: parsed.values.key,
          status,
          limit,
        });
        if (parsed.values.json) {
          printJson(dependencies.stdout, rows);
        } else {
          dependencies.stdout(formatRuns(rows));
        }
        return 0;
      }
      case "status": {
        const parsed = parseArgs({
          args,
          options: { ...adminOption, ...jsonOption },
          allowPositionals: true,
        });
        const [invocationId] = requirePositionals(
          parsed.positionals,
          1,
          "status <invocation-id>",
        );
        const adminUrl =
          parsed.values["admin-url"] ??
          dependencies.env.LAB_ADMIN_URL ??
          "http://127.0.0.1:9070";
        const rows = await queryRows(
          dependencies.fetch,
          adminUrl,
          `SELECT id, target, status, created_at, modified_at, completed_at, completion_result, last_failure FROM sys_invocation WHERE id = ${sqlLiteral(invocationId)} LIMIT 1`,
        );
        if (rows[0] === undefined) {
          throw new Error(`invocation '${invocationId}' was not found`);
        }
        const parsedRow = InvocationDetailSchema.safeParse(rows[0]);
        if (!parsedRow.success) {
          throw new Error(
            `Restate returned an invalid invocation record: ${parsedRow.error.message}`,
          );
        }
        const row: InvocationDetail = parsedRow.data;
        if (parsed.values.json) {
          printJson(dependencies.stdout, row);
        } else {
          dependencies.stdout(formatStatus(row));
        }
        return 0;
      }
      default:
        throw new Error(`unknown command '${command}'\n\n${HELP}`);
    }
  } catch (error) {
    dependencies.stderr(`lab: ${errorMessage(error)}\n`);
    return 1;
  }
}

async function invoke(
  fetcher: typeof fetch,
  baseUrl: string,
  mode: "call" | "send",
  target: [string, string, string],
  input: unknown,
): Promise<unknown> {
  const targetPath = target.map(encodeURIComponent).join("/");
  const response = await postJson(
    fetcher,
    appendPath(baseUrl, `/restate/${mode}/${targetPath}`),
    input,
    `invoking ${target[0]}/${target[1]}/${target[2]}`,
  );
  return response;
}

async function readInput(
  values: { input?: string; "input-file"?: string },
  dependencies: CliDependencies,
): Promise<unknown> {
  const inlineInput = values.input;
  const inputFile = values["input-file"];
  if (inlineInput !== undefined && inputFile !== undefined) {
    throw new Error("use either --input or --input-file, not both");
  }
  if (inlineInput !== undefined) {
    return parseJson(inlineInput, "--input");
  }
  if (inputFile !== undefined) {
    const contents = await dependencies.readFile(inputFile, "utf8");
    return parseJson(contents, `input file '${inputFile}'`);
  }
  return {};
}

async function listRuns(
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

async function queryRows(
  fetcher: typeof fetch,
  adminUrl: string,
  query: string,
): Promise<unknown[]> {
  const result = await postJson(
    fetcher,
    appendPath(adminUrl, "/query"),
    { query },
    "querying Restate invocation state",
    { accept: "application/json" },
  );
  return QueryResultSchema.parse(result).rows;
}

async function postJson(
  fetcher: typeof fetch,
  url: string,
  body: unknown,
  operation: string,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const response = await fetcher(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const result = parseResponseBody(text);
  if (!response.ok) {
    const source = response.headers.get("x-restate-error-source");
    const sourceText = source === null ? "" : ` (${source})`;
    const detail =
      text.length === 0 ? response.statusText : errorDetail(result);
    throw new Error(
      `${operation} failed: HTTP ${response.status}${sourceText}: ${detail}`,
    );
  }
  return result;
}

function parseResponseBody(text: string): unknown {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function parseJson(text: string, source: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`${source} is not valid JSON`, { cause: error });
  }
}

function appendPath(baseUrl: string, path: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`URL must use HTTP or HTTPS: '${baseUrl}'`);
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function requirePositionals(
  positionals: string[],
  count: number | [number, number],
  usage: string,
): string[] {
  const [minimum, maximum] = Array.isArray(count) ? count : [count, count];
  if (positionals.length < minimum || positionals.length > maximum) {
    throw new Error(`expected ${usage}`);
  }
  if (positionals.some((value) => value.length === 0)) {
    throw new Error(`expected non-empty values for ${usage}`);
  }
  return positionals;
}

function parseLimit(value: string | undefined): number {
  if (value === undefined) return 25;
  if (!/^[1-9]\d*$/.test(value)) {
    throw new Error("--limit must be a positive integer from 1 to 1000");
  }
  const limit = Number(value);
  if (limit > 1000) {
    throw new Error("--limit must be a positive integer from 1 to 1000");
  }
  return limit;
}

function sqlLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function formatStatus(row: InvocationDetail): string {
  const lines = [
    `Invocation: ${row.id}`,
    `Target: ${row.target}`,
    `Status: ${row.status}`,
    `Created: ${row.created_at ?? "unknown"}`,
    `Modified: ${row.modified_at ?? "unknown"}`,
  ];
  if (row.completed_at !== undefined && row.completed_at !== null) {
    lines.push(`Completed: ${row.completed_at}`);
  }
  if (row.completion_result !== undefined && row.completion_result !== null) {
    lines.push(`Result: ${row.completion_result}`);
  }
  if (row.last_failure !== undefined && row.last_failure !== null) {
    lines.push(`Last failure: ${row.last_failure}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatRuns(rows: InvocationRow[]): string {
  if (rows.length === 0) return "No matching invocations found.\n";
  const header = "ID\tSTATUS\tTARGET\tCREATED";
  const values = rows.map((row) =>
    [row.id, row.status, row.target, String(row.created_at ?? "")].join("\t"),
  );
  return `${[header, ...values].join("\n")}\n`;
}

function printJson(stdout: (text: string) => void, value: unknown): void {
  stdout(`${JSON.stringify(value, null, 2)}\n`);
}

function errorDetail(value: unknown): string {
  if (typeof value === "string") return value;
  const parsed = ErrorBodySchema.safeParse(value);
  if (parsed.success) return parsed.data.message;
  return JSON.stringify(value) ?? String(value);
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
