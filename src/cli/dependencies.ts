import { readFile } from "node:fs/promises";

export interface CliDependencies {
  fetch: typeof fetch;
  readFile: typeof readFile;
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export const defaultDependencies: CliDependencies = {
  fetch,
  readFile,
  env: process.env,
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

export function resolveIngressUrl(
  override: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  return override ?? env.LAB_INGRESS_URL ?? "http://127.0.0.1:8080";
}

export function resolveAdminUrl(
  override: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  return override ?? env.LAB_ADMIN_URL ?? "http://127.0.0.1:9070";
}
