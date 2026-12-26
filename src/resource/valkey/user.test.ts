import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { userInfo } from "node:os";
import type { ObjectContext } from "@restatedev/restate-sdk";
import { afterEach, beforeEach, it, vi } from "vitest";
import { modelRoutes } from "../../runtime/model.ts";
import { resolveSecretTemplate } from "../../template/render.ts";
import {
  createSshProfileRegistry,
  sshProfileRegistry,
} from "../ssh/profiles.ts";
import type { SshPipeArgs } from "../ssh/service.ts";
import { valkeyUser, type ValkeyUserSpec } from "./user.ts";

const first = {
  host: "cache.example",
  hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
  user: userInfo().username,
};
const registry = createSshProfileRegistry({
  defaultProfile: "cache",
  profiles: [
    { ...first, name: "cache" },
    { ...first, name: "alias", host: "cache-alias.example" },
    { ...first, name: "other-store", user: `${first.user}-other` },
    {
      ...first,
      name: "other-host",
      hostKeyFingerprint: `SHA256:${"B".repeat(43)}`,
    },
  ],
});
beforeEach(() => {
  vi.spyOn(sshProfileRegistry, "defaultName").mockImplementation(
    registry.defaultName,
  );
  vi.spyOn(sshProfileRegistry, "resolve").mockImplementation(registry.resolve);
});
afterEach(() => vi.restoreAllMocks());

const routes = modelRoutes(valkeyUser).object;
const owner = "CacheWorkflow";
const spec: ValkeyUserSpec = {
  userName: "cache-user",
  adminSecretRef: "acl.admin",
};
const managedInput = { owner, expectedVersion: null, input: { spec } };

const adminPassword = "test-only admin password";
const userPassword = "test-only password with a quote ' and newline\n";
const userHash = createHash("sha256").update(userPassword).digest("hex");
const storedHash = createHash("sha256")
  .update("other credential")
  .digest("hex");

const fakePodman = `import os
import subprocess

def podman(argv, *, input, env, **kwargs):
    assert env[b"VALKEYCLI_AUTH"] == os.environb[b"TEST_ADMIN"]
    assert all(os.environ["TEST_ADMIN"] not in arg for arg in argv)
    assert all(os.environ["TEST_HASH"] not in arg for arg in argv)
    if "SETUSER" in argv:
        assert "-x" in argv and "resetpass" in argv
        assert input == ("#" + os.environ["TEST_HASH"]).encode()
    return subprocess.CompletedProcess(argv, 0, os.environb[b"TEST_REPLY"])

subprocess.run = podman
`;

function fakeContext({ exists = true, exerciseScript = false } = {}) {
  const state = new Map<string, unknown>();
  const commands: string[] = [];
  const transcript: unknown[] = [];
  const remote = {
    exists,
    saved: exists,
    failSave: false,
    passwordMatches: false,
  };
  const ctx = {
    key: "cache.acl-user",
    date: { now: async () => Date.UTC(2026, 0, 1) },
    run: (_name: string, fn: () => unknown) => fn(),
    get: async (key: string) => state.get(key) ?? null,
    set: (key: string, value: unknown) => state.set(key, value),
    clear: (key: string) => state.delete(key),
    objectClient: () => ({
      pipeExec: async (input: SshPipeArgs) => {
        const request = input.shell?.env?.VALKEY_ACL_REQUEST;
        if (request === undefined) throw new Error("Missing ACL request");
        const [, , , , [operation]] = JSON.parse(request) as [
          string,
          string,
          string,
          boolean,
          string[],
        ];
        commands.push(operation);
        transcript.push(input);
        const user = remote.exists
          ? {
              flags: remote.passwordMatches ? ["on"] : ["on", "nopass"],
              passwords: [remote.passwordMatches ? userHash : storedHash],
              keys: "~*",
              channels: "&*",
              commands: "+@all",
              selectors: [],
            }
          : null;
        let reply: unknown = "OK";
        if (operation === "GETUSER") reply = user;
        if (operation === "SETUSER") {
          remote.exists = true;
          remote.passwordMatches = exerciseScript;
          remote.saved = false;
        }
        if (operation === "DELUSER") {
          reply = remote.exists ? 1 : 0;
          remote.exists = false;
          remote.saved = false;
        }
        if (operation === "SAVE") {
          if (remote.failSave) {
            throw new Error(`Remote diagnostic: ${storedHash}`);
          }
          remote.saved = true;
        }
        let stdout = "";
        if (exerciseScript) {
          const { localPrefix, command } = input;
          if (!("text" in localPrefix) || Array.isArray(command)) {
            throw new Error("Expected a templated credential and a script");
          }
          const stdin = await resolveSecretTemplate(
            localPrefix.text,
            localPrefix.secretReferences ?? {},
            async (ref) =>
              ref === spec.adminSecretRef ? adminPassword : userPassword,
          );
          const result = spawnSync(
            "python3",
            ["-c", fakePodman + command.script],
            {
              input: stdin,
              encoding: "utf8",
              env: {
                ...process.env,
                ...input.shell?.env,
                TEST_ADMIN: adminPassword,
                TEST_HASH: userHash,
                TEST_REPLY: JSON.stringify(reply),
              },
            },
          );
          if (result.status !== 0) throw new Error(result.stderr);
          stdout = result.stdout;
        } else if (operation === "GETUSER") {
          stdout = JSON.stringify(
            remote.exists
              ? {
                  on: true,
                  nopass: true,
                  passwordCount: 0,
                  passwordMatches: false,
                  keys: ["~*"],
                  channels: ["&*"],
                  commands: ["+@all"],
                  hasSelectors: false,
                }
              : null,
          );
        }
        const result = {
          host: "cache.example",
          exitCode: 0,
          stdout,
          stderr: "",
        };
        transcript.push(result);
        return result;
      },
    }),
  } as unknown as ObjectContext;
  return { ctx, state, commands, remote, transcript };
}

it("rejects conflicting owners, stale versions and retargeting before contacting Valkey", async ({
  expect,
}) => {
  const { ctx, commands } = fakeContext();
  const first = await routes.applyManaged(ctx, managedInput);
  const matchingAlias = await routes.applyManaged(ctx, {
    ...managedInput,
    expectedVersion: first.claim.version,
    input: { spec: { ...spec, ssh: "alias" } },
  });
  expect(matchingAlias.claim.target).toBe(first.claim.target);
  expect(matchingAlias.result.changed).toBe(false);
  expect(commands).not.toContain("SAVE");
  commands.length = 0;

  await expect(
    routes.applyManaged(ctx, {
      ...managedInput,
      owner: "OtherWorkflow",
      expectedVersion: matchingAlias.claim.version,
    }),
  ).rejects.toThrow("resource is claimed");
  await expect(
    routes.applyManaged(ctx, {
      ...managedInput,
      expectedVersion: first.claim.version,
    }),
  ).rejects.toThrow("stale resource version");
  for (const changes of [
    { userName: "another-user" },
    { containerName: "another-cache" },
    { ssh: "other-store" },
    { ssh: "other-host" },
  ]) {
    await expect(
      routes.applyManaged(ctx, {
        ...managedInput,
        expectedVersion: matchingAlias.claim.version,
        input: { spec: { ...spec, ...changes } },
      }),
    ).rejects.toThrow("resource target does not match");
  }
  await expect(routes.apply(ctx, { spec })).rejects.toThrow(
    "resource is claimed",
  );
  await expect(
    routes.destroy(ctx, { spec, allowDestroy: true }),
  ).rejects.toThrow("resource is claimed");
  expect(commands).toEqual([]);
  expect(await routes.ownershipStatus(ctx)).toEqual(matchingAlias.claim);
});

it("saves a created user without granting permission to delete or forget it", async ({
  expect,
}) => {
  const { ctx, commands, remote } = fakeContext({ exists: false });
  const applied = await routes.applyManaged(ctx, managedInput);
  expect(applied).toMatchObject({
    converged: true,
    result: { changed: true },
    claim: { binding: "unknown" },
  });
  expect(commands.filter((action) => action !== "GETUSER")).toEqual([
    "SETUSER",
    "SAVE",
  ]);
  expect(remote.saved).toBe(true);
  const snapshot = await routes.status(ctx);
  commands.length = 0;

  const { target, version } = applied.claim;
  const request = { owner, target, version };
  expect(await routes.destroyManaged(ctx, request)).toMatchObject({
    outcome: "blocked",
  });
  expect(await routes.forgetManaged(ctx, request)).toMatchObject({
    outcome: "blocked",
  });
  expect(await routes.ownershipStatus(ctx)).toEqual(applied.claim);
  expect(await routes.status(ctx)).toEqual(snapshot);
  expect(commands).toEqual([]);
});

it("requires standalone destroy approval, protects the default user and saves deletion", async ({
  expect,
}) => {
  const { ctx, commands, remote } = fakeContext();
  await expect(routes.destroy(ctx, { spec })).rejects.toThrow(
    "requires allowDestroy=true",
  );
  await expect(
    routes.destroy(ctx, {
      spec: { ...spec, userName: "default" },
      allowDestroy: true,
    }),
  ).rejects.toThrow("default Valkey user cannot be destroyed");
  expect(commands).toEqual([]);

  await routes.destroy(ctx, { spec, allowDestroy: true });
  expect(commands).toEqual(["DELUSER", "SAVE"]);
  expect(remote).toMatchObject({ exists: false, saved: true });

  const defaults = fakeContext();
  const applied = await routes.applyManaged(defaults.ctx, {
    ...managedInput,
    input: { spec: { ...spec, userName: "default" } },
  });
  defaults.commands.length = 0;
  expect(applied.claim.protected).toBe(true);
  const { target, version } = applied.claim;
  expect(
    await routes.destroyManaged(defaults.ctx, { owner, target, version }),
  ).toMatchObject({
    outcome: "blocked",
    reason: expect.stringContaining("protected"),
  });
  expect(defaults.commands).toEqual([]);
});

it("retries ACL persistence after a failed save without authorizing a competing owner", async ({
  expect,
}) => {
  const { ctx, commands, remote } = fakeContext({ exists: false });
  remote.failSave = true;
  await expect(routes.applyManaged(ctx, managedInput)).rejects.toThrow(
    "Valkey ACL SAVE failed",
  );
  expect(remote).toMatchObject({ exists: true, saved: false });
  const claim = await routes.ownershipStatus(ctx);
  expect(claim).toMatchObject({ owner, phase: "provisional" });
  expect(JSON.stringify(await routes.status(ctx))).not.toContain(storedHash);

  commands.length = 0;
  await expect(
    routes.applyManaged(ctx, {
      ...managedInput,
      owner: "OtherWorkflow",
      expectedVersion: claim?.version ?? null,
    }),
  ).rejects.toThrow("resource is claimed");
  expect(commands).toEqual([]);

  remote.failSave = false;
  await routes.applyManaged(ctx, {
    ...managedInput,
    expectedVersion: claim?.version ?? null,
  });
  expect(commands.filter((action) => action !== "GETUSER")).toEqual(["SAVE"]);
  expect(remote.saved).toBe(true);
});

it("compares and rotates passwords without returning plaintext or verifiers from SSH", async ({
  expect,
}) => {
  const { ctx, state, remote, transcript } = fakeContext({
    exerciseScript: true,
  });
  await routes.applyManaged(ctx, {
    ...managedInput,
    input: { spec: { ...spec, secretRef: "acl.consumer" } },
  });
  expect(remote.saved).toBe(true);
  expect(await routes.status(ctx)).toMatchObject({
    observation: { observed: { passwordMatches: true } },
  });
  const persisted = JSON.stringify([transcript, [...state]]);
  for (const value of [
    adminPassword,
    userPassword.trim(),
    userHash,
    storedHash,
  ]) {
    expect(persisted).not.toContain(value);
  }
});
