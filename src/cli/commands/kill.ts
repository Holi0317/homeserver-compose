import { Command } from "@commander-js/extra-typings";
import { resolveAdminUrl, type CliDependencies } from "../dependencies.ts";
import { adminUrlOption, jsonOption, parsePositional } from "../options.ts";
import { appendPath, requestJson } from "../restate.ts";
import { printJson } from "../render.ts";

export function killCommand(dependencies: CliDependencies) {
  return new Command("kill")
    .description(
      "Force-finalize a corrupted or zombie invocation (completed-with-failure)",
    )
    .addOption(adminUrlOption())
    .addOption(jsonOption())
    .argument("<invocation-id>", "Invocation ID to kill", parsePositional)
    .action(async (invocationId, opts) => {
      const result = await requestJson(
        dependencies.fetch,
        appendPath(
          resolveAdminUrl(opts.adminUrl, dependencies.env),
          `/invocations/${encodeURIComponent(invocationId)}/kill`,
        ),
        { method: "PATCH", operation: `killing invocation '${invocationId}'` },
      );
      if (opts.json === true || result !== null) {
        printJson(dependencies.stdout, result);
      }
    });
}
