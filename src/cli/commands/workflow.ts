import * as z from "zod";
import { defineCommand, defineOptions } from "zodline";
import { resolveIngressUrl, type CliDependencies } from "../dependencies.ts";
import { readInput } from "../input.ts";
import { inputFileOption, inputOption, ingressUrlOption } from "../options.ts";
import { invoke } from "../restate.ts";
import { printJson } from "../render.ts";

const options = defineOptions(
  z.object({
    input: inputOption,
    inputFile: inputFileOption,
    ingressUrl: ingressUrlOption,
    send: z
      .boolean()
      .optional()
      .describe("Submit asynchronously (default for the run handler)"),
    wait: z
      .boolean()
      .optional()
      .describe("Wait for completion (request/response)"),
  }),
);

export function workflowCommand(dependencies: CliDependencies) {
  return defineCommand({
    description:
      "Invoke a workflow; each workflow id is single-use, so bump it per dev iteration",
    examples: [
      "lab workflow <workflow> <key> [handler]",
      "lab workflow AppCaddy caddy-deploy-20261016 --input '{\"restartContainer\":false}'",
    ],
    options,
    args: z.tuple([
      z.string().min(1).describe("Workflow service name, e.g. AppCaddy"),
      z
        .string()
        .min(1)
        .describe("Workflow id; single-use, encode a run id like caddy#run-3"),
      z.string().min(1).default("run").describe("Handler name (default: run)"),
    ]),
    action: async (opts, [workflow, key, handler]) => {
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
    },
  });
}
