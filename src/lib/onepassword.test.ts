import { expect, it, vi } from "vitest";
import { onePassword } from "./onepassword.ts";
import { SecretRefSchema } from "./secrets.ts";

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

const ref = "valkey.admin-password";

function answer(error: CliError | null, stdout: string) {
  execFile.mockImplementationOnce((binary, args, _options, callback) => {
    expect([binary, args]).toEqual([
      "op",
      ["read", "--", "op://homelab/valkey.admin-password/password"],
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

it.each(["op://other/item/password", "../item", "item_name", "name\n"])(
  "rejects provider paths and invalid logical names (%j)",
  (name) => expect(SecretRefSchema.safeParse(name).success).toBe(false),
);
