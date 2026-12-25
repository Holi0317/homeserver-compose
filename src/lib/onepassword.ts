import { execFile } from "node:child_process";
import type { SecretStore } from "./secrets.ts";

const VAULT = "homelab";
const TIMEOUT_MS = 60_000;

export const onePassword: SecretStore = {
  resolve(ref) {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    execFile(
      "op",
      ["read", "--", `op://${VAULT}/${ref}/password`],
      { encoding: "utf8", timeout: TIMEOUT_MS, killSignal: "SIGKILL" },
      (error, stdout) => {
        if (error === null) {
          resolve(stdout.replace(/\r?\n$/, ""));
        } else {
          // Neither the CLI error nor its output is safe for the journal.
          const message = error.killed
            ? "1Password secret read timed out"
            : error.code === "ENOENT"
              ? "1Password CLI (op) was not found"
              : "1Password secret read failed";
          reject(new Error(`${message} (${ref})`));
        }
      },
    );
    return promise;
  },
  async verify(ref) {
    await onePassword.resolve(ref);
  },
};
