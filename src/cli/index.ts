import * as z from "zod";
import { Command, CommanderError } from "@commander-js/extra-typings";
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
  const program = new Command("lab")
    .description("Homelab Restate control CLI")
    .configureOutput({
      writeOut: dependencies.stdout,
      writeErr: dependencies.stderr,
      outputError: (message, write) =>
        write(
          `lab: ${message.replace(/^error: unknown option/, "Unknown option").replace(/^error: /, "")}`,
        ),
    })
    .exitOverride()
    .helpCommand(false);
  const state = program
    .command("state")
    .description("Manage virtual-object state");
  state.addCommand(stateWipeCommand(dependencies).copyInheritedSettings(state));
  program.addCommand(modelCommand(dependencies).copyInheritedSettings(program));
  program.addCommand(workflowCommand(dependencies, program));
  for (const command of [
    runsCommand(dependencies),
    statusCommand(dependencies),
    killCommand(dependencies),
    purgeCommand(dependencies),
  ]) {
    program.addCommand(command.copyInheritedSettings(program));
  }

  const args = argv[0] === "help" ? [...argv.slice(1), "--help"] : argv;
  try {
    await program.parseAsync(args, { from: "user" });
    return 0;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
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
