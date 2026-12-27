import { execFile } from "node:child_process";
import type { SecretStore } from "./store.ts";

const VAULT = "homelab";
const TIMEOUT_MS = 60_000;

// Consume the launch credential before the worker starts handling requests.
const token = process.env.OP_SERVICE_ACCOUNT_TOKEN;
delete process.env.OP_SERVICE_ACCOUNT_TOKEN;

function itemTitle(ref: string): string {
  if (ref === "jellyfin/oidc-client-secret") {
    return "holi0317-zitadel-oidc-app-c2306758-6382-479a-a427-46e57eca51b7-apply-credential-credential-clientSecret";
  }
  const title = ref.replaceAll("/", ".");
  if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(title)) {
    throw new Error("Invalid 1Password item title");
  }
  return title;
}

export const onePassword: SecretStore = {
  async resolve(ref) {
    const title = itemTitle(ref);
    if (!token?.trim()) {
      throw new Error("1Password service account token is required");
    }
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    execFile(
      "op",
      ["read", "--", `op://${VAULT}/${title}/password`],
      {
        encoding: "utf8",
        timeout: TIMEOUT_MS,
        killSignal: "SIGKILL",
        // Do not inherit OP_SESSION_* or OP_CONNECT_* credentials.
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          OP_SERVICE_ACCOUNT_TOKEN: token,
        },
      },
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
