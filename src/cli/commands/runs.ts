import * as z from "zod";
import { Command, Option } from "@commander-js/extra-typings";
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

const limitSchema = z.coerce.number().int().min(1).max(1000);

export function runsCommand(dependencies: CliDependencies) {
  return new Command("runs")
    .description("List Restate invocations")
    .addHelpText(
      "after",
      "\nExamples:\n  lab runs --service AppCaddy --limit 10",
    )
    .addOption(adminUrlOption())
    .addOption(jsonOption())
    .option("--all", "Include completed invocations (excluded by default)")
    .option("--service <name>", "Filter by target service name")
    .option("--key <key>", "Filter by target service key")
    .addOption(
      new Option("--status <status>", "Filter by invocation status").choices([
        ...INVOCATION_STATUSES,
      ]),
    )
    .option(
      "--limit <count>",
      "Maximum number of invocations to list (1-1000)",
      (value) => limitSchema.parse(value),
      25,
    )
    .action(async (opts) => {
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
    });
}
