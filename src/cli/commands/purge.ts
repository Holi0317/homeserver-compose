import { Command } from "@commander-js/extra-typings";
import { resolveAdminUrl, type CliDependencies } from "../dependencies.ts";
import { adminUrlOption, jsonOption, parsePositional } from "../options.ts";
import { appendPath, requestJson } from "../restate.ts";
import { printJson } from "../render.ts";

export function purgeCommand(dependencies: CliDependencies) {
  return new Command("purge")
    .description("Clear the journal of a killed invocation")
    .addOption(adminUrlOption())
    .addOption(jsonOption())
    .argument("<invocation-id>", "Invocation ID to purge", parsePositional)
    .action(async (invocationId, opts) => {
      const result = await requestJson(
        dependencies.fetch,
        appendPath(
          resolveAdminUrl(opts.adminUrl, dependencies.env),
          `/invocations/${encodeURIComponent(invocationId)}/purge-journal`,
        ),
        {
          method: "PATCH",
          operation: `purging journal of invocation '${invocationId}'`,
        },
      );
      if (opts.json === true || result !== null) {
        printJson(dependencies.stdout, result);
      }
    });
}
