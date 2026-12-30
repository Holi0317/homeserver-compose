import { Command, InvalidArgumentError } from "@commander-js/extra-typings";
import { resolveIngressUrl, type CliDependencies } from "../dependencies.ts";
import { readInput } from "../input.ts";
import {
  inputFileOption,
  inputOption,
  ingressUrlOption,
  parsePositional,
} from "../options.ts";
import { invoke } from "../restate.ts";
import { printJson } from "../render.ts";

export function workflowCommand(
  dependencies: CliDependencies,
  parent: Command,
) {
  const workflow = new Command("workflow")
    .copyInheritedSettings(parent)
    .enablePositionalOptions()
    .description(
      "Invoke a workflow or manage its owned resources; each workflow run id is single-use",
    )
    .addHelpText(
      "after",
      "\nExamples:\n  lab workflow AppCaddy caddy-deploy-20261016 --input '{\"restartContainer\":false}'\n  lab workflow status AppCaddy",
    )
    .addOption(inputOption())
    .addOption(inputFileOption())
    .addOption(ingressUrlOption())
    .option("--send", "Submit asynchronously (default for the run handler)")
    .option("--wait", "Wait for completion (request/response)")
    .argument(
      "<workflow>",
      "Workflow service name, e.g. AppCaddy",
      parsePositional,
    )
    .argument(
      "<key>",
      "Workflow id; single-use, encode a run id like caddy#run-3",
      parsePositional,
    )
    .argument("[handler]", "Handler name", parsePositional, "run")
    .action(async (workflow, key, handler, opts) => {
      if (opts.send === true && opts.wait === true) {
        throw new Error("--send and --wait are mutually exclusive");
      }
      const input = await readInput(opts, dependencies);
      const send = opts.send ?? (!opts.wait && handler === "run");
      const result = await invoke(
        dependencies.fetch,
        resolveIngressUrl(opts.ingressUrl, dependencies.env),
        send ? "send" : "call",
        [workflow, key, handler],
        input,
      );
      printJson(dependencies.stdout, result);
    });

  type Operation = "status" | "prune" | "destroy" | "forget";

  function ownerCommand(operation: Operation, description: string) {
    return new Command(operation)
      .copyInheritedSettings(workflow)
      .description(description)
      .addOption(ingressUrlOption())
      .argument("<workflow>", "Exact workflow name", parsePositional);
  }

  async function callOwner(
    operation: Operation,
    name: string,
    ingressUrl: string | undefined,
    input: object,
  ) {
    for (const [key, option] of [
      ["input", "--input"],
      ["inputFile", "--input-file"],
      ["send", "--send"],
      ["wait", "--wait"],
    ] as const) {
      if (workflow.opts()[key] !== undefined)
        throw new Error(`Unknown option '${option}' for workflow ${operation}`);
    }
    const result = await invoke(
      dependencies.fetch,
      resolveIngressUrl(
        ingressUrl ?? workflow.opts().ingressUrl,
        dependencies.env,
      ),
      "call",
      ["WorkflowOwner", name, operation],
      input,
    );
    printJson(dependencies.stdout, result);
  }

  workflow.addCommand(
    ownerCommand("status", "Show ownership status and generation").action(
      (name, opts) => callOwner("status", name, opts.ingressUrl, {}),
    ),
  );
  workflow.addCommand(
    ownerCommand("prune", "Prune pending resources at the reviewed generation")
      .requiredOption(
        "--generation <n>",
        "Generation from status",
        parseGeneration,
      )
      .action((name, opts) =>
        callOwner("prune", name, opts.ingressUrl, {
          generation: opts.generation,
        }),
      ),
  );
  workflow.addCommand(
    ownerCommand(
      "destroy",
      "Retire all owned resources at the reviewed generation",
    )
      .requiredOption(
        "--generation <n>",
        "Generation from status",
        parseGeneration,
      )
      .requiredOption(
        "--confirm <workflow>",
        "Exact workflow name to confirm retirement",
      )
      .action((name, opts) => {
        if (opts.confirm !== name) {
          throw new Error("--confirm must exactly match the workflow name");
        }
        return callOwner("destroy", name, opts.ingressUrl, {
          generation: opts.generation,
          confirm: opts.confirm,
        });
      }),
  );
  workflow.addCommand(
    ownerCommand(
      "forget",
      "Relinquish a tracked resource without removing the artifact",
    )
      .argument("<model>", "Exact resource model name", parsePositional)
      .argument("<key>", "Exact resource key", parsePositional)
      .requiredOption(
        "--generation <n>",
        "Generation from status",
        parseGeneration,
      )
      .requiredOption(
        "--reason <text>",
        "Audit reason for retaining the artifact",
      )
      .action((name, model, key, opts) => {
        const reason = opts.reason.trim();
        if (reason.length === 0 || reason.length > 500)
          throw new Error("--reason must contain 1–500 characters");
        return callOwner("forget", name, opts.ingressUrl, {
          generation: opts.generation,
          model,
          key,
          reason,
        });
      }),
  );
  return workflow;
}

function parseGeneration(value: string): number {
  const generation = Number(value);
  if (!value || /\D/.test(value) || !Number.isSafeInteger(generation)) {
    throw new InvalidArgumentError("Expected a nonnegative safe integer");
  }
  return generation;
}
