import * as z from "zod";
import { defineCommand, defineOptions } from "zodline";
import { resolveAdminUrl, type CliDependencies } from "../dependencies.ts";
import { adminUrlOption, jsonOption } from "../options.ts";
import { appendPath, requestJson } from "../restate.ts";
import { printJson } from "../render.ts";

const options = defineOptions(
  z.object({ adminUrl: adminUrlOption, json: jsonOption }),
);

export function stateWipeCommand(dependencies: CliDependencies) {
  return defineCommand({
    description:
      "Reset one virtual-object instance's KV state (targeted, per-instance)",
    examples: [
      "lab state wipe <service> <key>",
      "lab state wipe File /etc/systemd/system/httpbin.container",
    ],
    options,
    args: z.tuple([
      z.string().min(1).describe("Virtual-object service name, e.g. File"),
      z
        .string()
        .min(1)
        .describe(
          "Instance (resource) key, e.g. /etc/systemd/system/httpbin.container",
        ),
    ]),
    action: async (opts, [service, objectKey]) => {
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
    },
  });
}
