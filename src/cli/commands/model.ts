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
      .describe("Submit asynchronously instead of request/response"),
  }),
);

export function modelCommand(dependencies: CliDependencies) {
  return defineCommand({
    description: "Invoke a model (virtual object) handler",
    examples: [
      "lab model <service> <key> <handler>",
      "lab model File /etc/example.conf refresh --input-file ./file-spec.json",
    ],
    options,
    args: z.tuple([
      z.string().min(1).describe("Model service name, e.g. File"),
      z
        .string()
        .min(1)
        .describe("Resource key, e.g. /etc/systemd/system/httpbin.container"),
      z
        .string()
        .min(1)
        .describe("Handler name, e.g. check, apply, refresh, status"),
    ]),
    action: async (opts, [service, key, handler]) => {
      const input = await readInput(opts, dependencies);
      const result = await invoke(
        dependencies.fetch,
        resolveIngressUrl(opts.ingressUrl, dependencies.env),
        opts.send === true ? "send" : "call",
        [service, key, handler],
        input,
      );
      printJson(dependencies.stdout, result);
    },
  });
}
