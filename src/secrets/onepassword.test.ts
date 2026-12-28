import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SecretRefSchema, type SecretStore } from "./store.ts";

type CliError = Error & { code?: string | number; killed?: boolean };
const { execFile } = vi.hoisted(() => ({
  execFile:
    vi.fn<
      (
        binary: string,
        args: string[],
        options: { env: NodeJS.ProcessEnv },
        callback: (
          error: CliError | null,
          stdout: string,
          stderr: string,
        ) => void,
      ) => { stdin: { on: () => void; end: (input: string) => void } } | void
    >(),
}));
vi.mock("node:child_process", () => ({ execFile }));

const ref = "valkey/admin-password";
let onePassword: SecretStore;

async function loadAdapter() {
  // Reload after stubbing the environment: the adapter consumes it at import.
  vi.resetModules();
  return await import("./onepassword.ts");
}

beforeEach(async () => {
  vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", "fake-service-account-token");
  vi.stubEnv("OP_SESSION_example", "fake-personal-session");
  vi.stubEnv("OP_CONNECT_HOST", "https://example.invalid");
  vi.stubEnv("OP_CONNECT_TOKEN", "fake-connect-token");
  ({ onePassword } = await loadAdapter());
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function answer(
  error: CliError | null,
  stdout: string,
  title = "valkey.admin-password",
) {
  execFile.mockImplementationOnce((binary, args, options, callback) => {
    expect([binary, args]).toEqual([
      "op",
      ["read", "--", `op://homelab/${title}/password`],
    ]);
    expect(options.env).toEqual({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      OP_SERVICE_ACCOUNT_TOKEN: "fake-service-account-token",
    });
    callback(error, stdout, "fake-secret-in-stderr");
  });
}

it("resolves the password field and removes only the CLI terminator", async ({
  expect,
}) => {
  answer(null, " line one\nline two \r\n");
  await expect(onePassword.resolve(ref)).resolves.toBe(" line one\nline two ");
});

it("removes the token from the worker environment", () => {
  expect(process.env.OP_SERVICE_ACCOUNT_TOKEN).toBeUndefined();
});

it.each([undefined, "   "])(
  "fails before invoking op when the service account token is %j",
  async (token) => {
    vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", token);
    const { onePassword: store } = await loadAdapter();
    const calls = execFile.mock.calls.length;
    await expect(store.resolve(ref)).rejects.toThrow(
      "1Password service account token is required",
    );
    expect(execFile.mock.calls).toHaveLength(calls);
  },
);

it("verifies readability without returning the secret", async ({ expect }) => {
  answer(null, "fake-secret-in-stdout\n");
  await expect(onePassword.verify(ref)).resolves.toBeUndefined();
});

it.each([
  [{ code: 1 }, "1Password secret read failed"],
  [{ code: "ENOENT" }, "1Password CLI (op) was not found"],
  [{ killed: true }, "1Password secret read timed out"],
] as const)("reports a safe CLI failure (%j)", async (properties, message) => {
  answer(
    Object.assign(new Error("fake-secret-in-error"), properties),
    "fake-secret-in-stdout",
  );
  await expect(onePassword.verify(ref)).rejects.toThrow(
    new Error(`${message} (${ref})`),
  );
});

it.each([
  ["postgres/nextcloud/password", "postgres.nextcloud.password"],
  ["postgres/nextcloud-password", "postgres.nextcloud-password"],
  ["jellyfin/oidc-client-secret", "jellyfin.oidc-client-secret"],
])("resolves %s to its existing item", async (name, title) => {
  answer(null, "fake-secret\n", title);
  await expect(onePassword.resolve(SecretRefSchema.parse(name))).resolves.toBe(
    "fake-secret",
  );
});

it("publishes only to homelab and sends the credential over stdin", async () => {
  const { onePassword: store } = await loadAdapterWithToken();
  const end = vi.fn();
  execFile.mockImplementationOnce((_, __, ___, callback) => {
    callback(null, "[]", "");
  });
  execFile.mockImplementationOnce((binary, args, _options, callback) => {
    expect(binary).toBe("/bin/sh");
    expect(args.slice(3)).toEqual([
      "item",
      "create",
      "-",
      "--vault",
      "homelab",
      "--format=json",
    ]);
    return {
      stdin: {
        on: () => undefined,
        end: (input) => {
          end(JSON.parse(input));
          callback(null, "fake-provider-response", "");
        },
      },
    };
  });
  await expect(
    store.create("jellyfin/oidc-client-secret", "sensitive-value", {
      appId: "500",
    }),
  ).resolves.toBeUndefined();
  expect(end).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "jellyfin.oidc-client-secret",
      fields: expect.arrayContaining([
        expect.objectContaining({
          label: "password",
          value: "sensitive-value",
        }),
        expect.objectContaining({
          label: "lab-secret-metadata",
          value: '{"appId":"500"}',
        }),
      ]),
    }),
  );
});

it("inspects metadata without returning plaintext", async () => {
  const { onePassword: store } = await loadAdapterWithToken();
  execFile
    .mockImplementationOnce((_, __, ___, cb) => {
      cb(null, '[{"id":"item1","title":"valkey.admin-password"}]', "");
    })
    .mockImplementationOnce((_, __, ___, cb) => {
      cb(
        null,
        JSON.stringify({
          fields: [
            { label: "password", value: "secret" },
            {
              label: "lab-secret-metadata",
              value: '{"issuer":"example","appId":"500"}',
            },
          ],
        }),
        "",
      );
    });
  await expect(store.inspect(ref)).resolves.toEqual({
    metadata: { issuer: "example", appId: "500" },
    hasValue: true,
  });
});

it.each([1, 2])("does not create over %i matching items", async (count) => {
  const { onePassword: store } = await loadAdapterWithToken();
  execFile.mockImplementationOnce((_, __, ___, cb) => {
    cb(
      null,
      JSON.stringify(
        Array.from({ length: count }, (_, id) => ({
          id: String(id),
          title: "valkey.admin-password",
        })),
      ),
      "",
    );
  });
  const calls = execFile.mock.calls.length;
  await expect(store.create(ref, "secret")).rejects.toThrow(
    count === 1 ? "destination already exists" : "Ambiguous",
  );
  expect(execFile.mock.calls).toHaveLength(calls + 1);
});

function loadAdapterWithToken() {
  vi.stubEnv("OP_SERVICE_ACCOUNT_TOKEN", "fake-service-account-token");
  return loadAdapter();
}

it.each(["item", "v2/item-1"])("accepts logical name %s", (name) => {
  expect(SecretRefSchema.parse(name)).toBe(name);
});

it.each([
  "",
  "op://other/item/password",
  "../item",
  "item.name",
  "item_name",
  "Item",
  "name\n",
  "item name",
  "/item",
  "item/",
  "item//name",
  "-item",
  "item-",
  "item--name",
  "item/-name",
])("rejects provider paths and invalid logical names (%j)", (name) => {
  expect(SecretRefSchema.safeParse(name).success).toBe(false);
});

it("rejects an unsafe item title before invoking the CLI", async () => {
  const calls = execFile.mock.calls.length;
  await expect(onePassword.resolve("item?field=password")).rejects.toThrow(
    "Invalid 1Password item title",
  );
  expect(execFile.mock.calls).toHaveLength(calls);
});
