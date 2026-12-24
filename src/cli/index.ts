import * as z from "zod";
import { defineConfig, processConfig } from "zodline";
import { killCommand } from "./commands/kill.ts";
import { modelCommand } from "./commands/model.ts";
import { purgeCommand } from "./commands/purge.ts";
import { runsCommand } from "./commands/runs.ts";
import { stateWipeCommand } from "./commands/state.ts";
import { statusCommand } from "./commands/status.ts";
import { workflowCommand } from "./commands/workflow.ts";
import { defaultDependencies, type CliDependencies } from "./dependencies.ts";

export async function runLabCli(
  argv: string[],
  overrides: Partial<CliDependencies> = {},
): Promise<number> {
  const dependencies = { ...defaultDependencies, ...overrides };
  const config = defineConfig({
    meta: {
      name: "lab",
      description: "Homelab Restate control CLI",
    },
    commands: {
      model: modelCommand(dependencies),
      workflow: workflowCommand(dependencies),
      runs: runsCommand(dependencies),
      status: statusCommand(dependencies),
      kill: killCommand(dependencies),
      purge: purgeCommand(dependencies),
      "state wipe": stateWipeCommand(dependencies),
    },
  });

  const args = argv[0] === "help" ? ["--help", ...argv.slice(1)] : argv;
  try {
    const result = processConfig(config, args);
    await result.command.action(result.options, result.args);
    return 0;
  } catch (error) {
    dependencies.stderr(`lab: ${formatError(error)}\n`);
    return 1;
  }
}

function formatError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return z.prettifyError(error);
  }
  return error instanceof Error ? error.message : String(error);
}
