import { Command } from "@commander-js/extra-typings";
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

export function workflowCommand(dependencies: CliDependencies) {
  return new Command("workflow")
    .description(
      "Invoke a workflow; each workflow id is single-use, so bump it per dev iteration",
    )
    .addHelpText(
      "after",
      "\nExamples:\n  lab workflow AppCaddy caddy-deploy-20261016 --input '{\"restartContainer\":false}'",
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
}
