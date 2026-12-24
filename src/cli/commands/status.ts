import * as z from "zod";
import { defineCommand, defineOptions } from "zodline";
import { resolveAdminUrl, type CliDependencies } from "../dependencies.ts";
import { InvocationDetailSchema, queryRows, sqlLiteral } from "../restate.ts";
import { formatStatus, printJson } from "../render.ts";
import { adminUrlOption, jsonOption } from "../options.ts";

const options = defineOptions(
  z.object({ adminUrl: adminUrlOption, json: jsonOption }),
);

export function statusCommand(dependencies: CliDependencies) {
  return defineCommand({
    description: "Show one invocation in detail",
    examples: ["lab status <invocation-id>"],
    options,
    args: z.tuple([z.string().min(1).describe("Invocation ID")]),
    action: async (opts, [invocationId]) => {
      const rows = await queryRows(
        dependencies.fetch,
        resolveAdminUrl(opts.adminUrl, dependencies.env),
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
      if (opts.json === true) {
        printJson(dependencies.stdout, parsedRow.data);
      } else {
        dependencies.stdout(formatStatus(parsedRow.data));
      }
    },
  });
}
