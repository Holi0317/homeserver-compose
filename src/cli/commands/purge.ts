import * as z from "zod";
import { defineCommand, defineOptions } from "zodline";
import { resolveAdminUrl, type CliDependencies } from "../dependencies.ts";
import { adminUrlOption, jsonOption } from "../options.ts";
import { appendPath, requestJson } from "../restate.ts";
import { printJson } from "../render.ts";

const options = defineOptions(
  z.object({ adminUrl: adminUrlOption, json: jsonOption }),
);

export function purgeCommand(dependencies: CliDependencies) {
  return defineCommand({
    description: "Clear the journal of a killed invocation",
    examples: ["lab purge <invocation-id>"],
    options,
    args: z.tuple([z.string().min(1).describe("Invocation ID to purge")]),
    action: async (opts, [invocationId]) => {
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
    },
  });
}
