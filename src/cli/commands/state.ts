import { Command } from "@commander-js/extra-typings";
import { resolveAdminUrl, type CliDependencies } from "../dependencies.ts";
import { adminUrlOption, jsonOption, parsePositional } from "../options.ts";
import { appendPath, requestJson } from "../restate.ts";
import { printJson } from "../render.ts";

export function stateWipeCommand(dependencies: CliDependencies) {
  return new Command("wipe")
    .description(
      "Reset one virtual-object instance's KV state (targeted, per-instance)",
    )
    .addHelpText(
      "after",
      "\nExamples:\n  lab state wipe File /etc/systemd/system/httpbin.container",
    )
    .addOption(adminUrlOption())
    .addOption(jsonOption())
    .argument(
      "<service>",
      "Virtual-object service name, e.g. File",
      parsePositional,
    )
    .argument(
      "<key>",
      "Instance (resource) key, e.g. /etc/systemd/system/httpbin.container",
      parsePositional,
    )
    .action(async (service, objectKey, opts) => {
      const result = await requestJson(
        dependencies.fetch,
        appendPath(
          resolveAdminUrl(opts.adminUrl, dependencies.env),
          `/services/${encodeURIComponent(service)}/state`,
        ),
        {
          method: "POST",
          body: { object_key: objectKey, new_state: {} },
          operation: `wiping state of ${service}/${objectKey}`,
        },
      );
      if (opts.json === true || result !== null) {
        printJson(dependencies.stdout, result);
      }
    });
}
