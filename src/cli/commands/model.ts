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

export function modelCommand(dependencies: CliDependencies) {
  return new Command("model")
    .description("Invoke a model (virtual object) handler")
    .addHelpText(
      "after",
      "\nExamples:\n  lab model File /etc/example.conf refresh --input-file ./file-spec.json",
    )
    .addOption(inputOption())
    .addOption(inputFileOption())
    .addOption(ingressUrlOption())
    .option("--send", "Submit asynchronously instead of request/response")
    .argument("<service>", "Model service name, e.g. File", parsePositional)
    .argument(
      "<key>",
      "Resource key, e.g. /etc/systemd/system/httpbin.container",
      parsePositional,
    )
    .argument(
      "<handler>",
      "Handler name, e.g. check, apply, refresh, status",
      parsePositional,
    )
    .action(async (service, key, handler, opts) => {
      const input = await readInput(opts, dependencies);
      const result = await invoke(
        dependencies.fetch,
        resolveIngressUrl(opts.ingressUrl, dependencies.env),
        opts.send === true ? "send" : "call",
        [service, key, handler],
        input,
      );
      printJson(dependencies.stdout, result);
    });
}
