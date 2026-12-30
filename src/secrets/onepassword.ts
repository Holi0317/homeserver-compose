import { execFile } from "node:child_process";
import * as z from "zod";
import type { SecretMetadata, SecretStore } from "./store.ts";

const VAULT = "homelab";
const TIMEOUT_MS = 60_000;

// Consume the launch credential before the worker starts handling requests.
const token = process.env.OP_SERVICE_ACCOUNT_TOKEN;
delete process.env.OP_SERVICE_ACCOUNT_TOKEN;

function itemTitle(ref: string): string {
  const title = ref.replaceAll("/", ".");
  if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(title)) {
    throw new Error("Invalid 1Password item title");
  }
  return title;
}

function runOp(
  ref: string,
  action: string,
  args: string[],
  input?: string,
): Promise<string> {
  if (!token?.trim()) {
    throw new Error("1Password service account token is required");
  }
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = execFile(
    input === undefined ? "op" : "/bin/sh",
    input === undefined
      ? args
      : [
          "-c",
          // On macOS op detects piped JSON on a FIFO, not Node's stdin socket.
          '(unset OP_SERVICE_ACCOUNT_TOKEN; exec /bin/cat) | exec op "$@"',
          "op",
          ...args,
        ],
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
        resolve(stdout);
      } else {
        // Neither the CLI error nor its output is safe for the journal.
        const message = error.killed
          ? `1Password ${action} timed out`
          : error.code === "ENOENT"
            ? "1Password CLI (op) was not found"
            : `1Password ${action} failed`;
        reject(new Error(`${message} (${ref})`));
      }
    },
  );
  if (input !== undefined) {
    child.stdin?.on("error", () => {
      reject(new Error(`1Password ${action} failed (${ref})`));
    });
    child.stdin?.end(input);
  }
  return promise;
}

function decode<Schema extends z.ZodType>(schema: Schema, text: string) {
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    throw new Error("1Password returned an invalid item response");
  }
}

const itemList = z.array(
  z.object({ id: z.string().min(1), title: z.string() }),
);
const itemFields = z.object({
  fields: z.array(
    z.object({ label: z.string(), value: z.string().optional() }),
  ),
});
const metadataLabel = "lab-secret-metadata";
const metadataSchema = z.record(z.string(), z.string());

async function destinationItem(ref: string) {
  const title = itemTitle(ref);
  const [item, duplicate] = decode(
    itemList,
    await runOp(ref, "item list", [
      "item",
      "list",
      "--vault",
      VAULT,
      "--format=json",
    ]),
  ).filter((item) => item.title === title);
  if (duplicate !== undefined)
    throw new Error("Ambiguous 1Password secret destination");
  return item;
}

async function exists(ref: string): Promise<boolean> {
  return (await destinationItem(ref)) !== undefined;
}

async function inspect(ref: string) {
  const item = await destinationItem(ref);
  if (item === undefined) return null;
  const { fields } = decode(
    itemFields,
    await runOp(ref, "item read", [
      "item",
      "get",
      "--vault",
      VAULT,
      "--format=json",
      "--",
      item.id,
    ]),
  );
  const [metadata, duplicate] = fields.filter(
    ({ label }) => label === metadataLabel,
  );
  if (
    duplicate !== undefined ||
    (metadata !== undefined && metadata.value === undefined)
  ) {
    throw new Error("Invalid 1Password secret metadata");
  }
  const passwords = fields.filter(({ label }) => label === "password");
  return {
    metadata:
      metadata === undefined
        ? {}
        : decode(metadataSchema, metadata.value ?? ""),
    hasValue: passwords.length === 1 && Boolean(passwords[0]?.value),
  };
}

async function create(
  ref: string,
  password: string,
  metadata?: SecretMetadata,
): Promise<void> {
  if (await exists(ref))
    throw new Error("1Password secret destination already exists");
  await runOp(
    ref,
    "item creation",
    ["item", "create", "-", "--vault", VAULT, "--format=json"],
    JSON.stringify({
      title: itemTitle(ref),
      category: "LOGIN",
      fields: [
        {
          id: "password",
          label: "password",
          purpose: "PASSWORD",
          type: "CONCEALED",
          value: password,
        },
        ...(metadata === undefined
          ? []
          : [
              {
                label: metadataLabel,
                type: "STRING",
                value: JSON.stringify(metadata),
              },
            ]),
      ],
    }),
  );
}

export const onePassword: SecretStore = {
  exists,
  inspect,
  create,
  async resolve(ref) {
    const title = itemTitle(ref);
    const stdout = await runOp(ref, "secret read", [
      "read",
      "--",
      `op://${VAULT}/${title}/password`,
    ]);
    return stdout.replace(/\r?\n$/, "");
  },
  async verify(ref) {
    await onePassword.resolve(ref);
  },
};
