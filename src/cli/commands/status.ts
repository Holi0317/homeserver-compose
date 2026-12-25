import { Command } from "@commander-js/extra-typings";
import { resolveAdminUrl, type CliDependencies } from "../dependencies.ts";
import { InvocationDetailSchema, queryRows, sqlLiteral } from "../restate.ts";
import { formatStatus, printJson } from "../render.ts";
import { adminUrlOption, jsonOption, parsePositional } from "../options.ts";

export function statusCommand(dependencies: CliDependencies) {
  return new Command("status")
    .description("Show one invocation in detail")
    .addOption(adminUrlOption())
    .addOption(jsonOption())
    .argument("<invocation-id>", "Invocation ID", parsePositional)
    .action(async (invocationId, opts) => {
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
    });
}
