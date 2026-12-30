import type { CliDependencies } from "./dependencies.ts";

export interface InputSource {
  input?: string;
  inputFile?: string;
}

export async function readInput(
  source: InputSource,
  dependencies: CliDependencies,
): Promise<unknown> {
  const inlineInput = source.input;
  const inputFile = source.inputFile;
  if (inlineInput !== undefined && inputFile !== undefined) {
    throw new Error("use either --input or --input-file, not both");
  }
  if (inlineInput !== undefined) {
    return parseJson(inlineInput, "--input");
  }
  if (inputFile !== undefined) {
    const contents = await dependencies.readFile(inputFile, "utf8");
    return parseJson(contents, `input file '${inputFile}'`);
  }
  return {};
}

function parseJson(text: string, source: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`${source} is not valid JSON`, { cause: error });
  }
}
