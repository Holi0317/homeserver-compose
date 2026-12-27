import { expect, it, vi } from "vitest";
import { onePassword } from "./onepassword.ts";
import { SecretRefSchema } from "./store.ts";

type CliError = Error & { code?: string | number; killed?: boolean };
const { execFile } = vi.hoisted(() => ({
  execFile:
    vi.fn<
      (
        binary: string,
        args: string[],
        options: unknown,
        callback: (
          error: CliError | null,
          stdout: string,
          stderr: string,
        ) => void,
      ) => void
    >(),
}));
vi.mock("node:child_process", () => ({ execFile }));

const ref = "valkey/admin-password";

function answer(
  error: CliError | null,
  stdout: string,
  title = "valkey.admin-password",
) {
  execFile.mockImplementationOnce((binary, args, _options, callback) => {
    expect([binary, args]).toEqual([
      "op",
      ["read", "--", `op://homelab/${title}/password`],
    ]);
    callback(error, stdout, "fake-secret-in-stderr");
  });
}

it("resolves the password field and removes only the CLI terminator", async ({
  expect,
}) => {
  answer(null, " line one\nline two \r\n");
  await expect(onePassword.resolve(ref)).resolves.toBe(" line one\nline two ");
});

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
  [
    "jellyfin/oidc-client-secret",
    "holi0317-zitadel-oidc-app-c2306758-6382-479a-a427-46e57eca51b7-apply-credential-credential-clientSecret",
  ],
])("resolves %s to its existing item", async (name, title) => {
  answer(null, "fake-secret\n", title);
  await expect(onePassword.resolve(SecretRefSchema.parse(name))).resolves.toBe(
    "fake-secret",
  );
});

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
