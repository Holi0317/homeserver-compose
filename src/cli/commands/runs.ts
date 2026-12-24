import * as z from "zod";
import { defineCommand, defineOptions } from "zodline";
import { resolveAdminUrl, type CliDependencies } from "../dependencies.ts";
import { adminUrlOption, jsonOption } from "../options.ts";
import { listRuns } from "../restate.ts";
import { formatRuns, printJson } from "../render.ts";

const INVOCATION_STATUSES = [
  "scheduled",
  "pending",
  "ready",
  "running",
  "paused",
  "backing-off",
  "suspended",
  "completed",
] as const;

const options = defineOptions(
  z.object({
    adminUrl: adminUrlOption,
    json: jsonOption,
    all: z
      .boolean()
      .optional()
      .describe("Include completed invocations (excluded by default)"),
    service: z.string().optional().describe("Filter by target service name"),
    key: z.string().optional().describe("Filter by target service key"),
    status: z
      .enum(INVOCATION_STATUSES)
      .optional()
      .describe("Filter by invocation status"),
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(25)
      .describe("Maximum number of invocations to list (1-1000)"),
  }),
);

export function runsCommand(dependencies: CliDependencies) {
  return defineCommand({
    description: "List Restate invocations",
    examples: [
      "lab runs [--all] [--service <name>] [--key <key>] [--status <status>] [--limit <count>] [--json]",
      "lab runs --service AppCaddy --limit 10",
    ],
    options,
    action: async (opts) => {
      const rows = await listRuns(
        dependencies.fetch,
        resolveAdminUrl(opts.adminUrl, dependencies.env),
        {
          all: opts.all ?? false,
          service: opts.service,
          key: opts.key,
          status: opts.status,
          limit: opts.limit,
        },
      );
      if (opts.json === true) {
        printJson(dependencies.stdout, rows);
      } else {
        dependencies.stdout(formatRuns(rows));
      }
    },
  });
}
