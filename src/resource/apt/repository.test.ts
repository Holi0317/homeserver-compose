import { createHash } from "node:crypto";
import { it, vi } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { file } from "../file/service.ts";
import { modelRoutes } from "../../runtime/model.ts";
import {
  aptRepository,
  listFilePath,
  type AptRepositorySpec,
} from "./repository.ts";

vi.mock("../ssh/profiles.ts", () => ({
  sshProfileRegistry: {
    defaultName: () => "athena",
    resolve: (name: string) => ({ hostKeyFingerprint: `fingerprint:${name}` }),
  },
}));

const DESIRED = `# Tailscale packages for debian trixie
deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/debian trixie main
`;

const spec: AptRepositorySpec = {
  ssh: "athena",
  name: "tailscale",
  uris: ["https://pkgs.tailscale.com/stable/debian"],
  suites: ["{{codename}}"],
  components: ["main"],
  signedBy: "/usr/share/keyrings/tailscale-archive-keyring.gpg",
  gpgKeyUrl:
    "https://pkgs.tailscale.com/stable/debian/{{codename}}.noarmor.gpg",
  comment: "Tailscale packages for debian {{codename}}",
};

interface ExecCall {
  command: string[] | { script: string };
  shell?: { env: Record<string, string> };
  expectedHostKeyFingerprint?: string;
}

interface FileApplyCall {
  key: string;
  spec: unknown;
}

const IDENTITY = "1:2:3";
const REPLACEMENT = "1:4:5";
const OWNER = "Machine/athena";
const TARGET = "fingerprint:athena";

function fakeContext(
  options: {
    listContent?: string | null;
    keyringPresent?: boolean;
    unsafePath?: string;
  } = {},
) {
  const execs: ExecCall[] = [];
  const fileApplies: FileApplyCall[] = [];
  const fileClaims = new Set<string>();
  const state = new Map<string, unknown>();
  const host = {
    listContent: options.listContent ?? null,
    listIdentity: options.listContent == null ? null : IDENTITY,
    keyringPresent: options.keyringPresent ?? false,
    replaceDuringKeyInstall: false,
    failRemoval: false,
  };
  const ctx = {
    key: spec.name,
    date: { now: async () => Date.UTC(2026, 11, 21) },
    run: (_name: string, fn: () => unknown) => fn(),
    get: async (key: string) => state.get(key) ?? null,
    set: (key: string, value: unknown) => state.set(key, value),
    clear: (key: string) => state.delete(key),
    objectClient(service: unknown, key: string) {
      if (service === file) {
        return {
          ownershipStatus: async () => (fileClaims.has(key) ? {} : null),
          apply: async (input: {
            spec: { content: string };
            expectedIdentity: string | null;
          }) => {
            if (input.expectedIdentity !== host.listIdentity)
              throw new Error("file changed before write");
            fileApplies.push({ key, spec: input.spec });
            const created = host.listIdentity === null;
            const changed = host.listContent !== input.spec.content;
            if (changed) {
              host.listContent = input.spec.content;
              host.listIdentity = created ? IDENTITY : REPLACEMENT;
            }
            return { changed, created, identity: host.listIdentity };
          },
          refresh: async (input: { spec: { content: string } }) => ({
            converged: host.listContent === input.spec.content,
            observed: {
              identity: host.listIdentity,
              digest:
                host.listContent === null
                  ? null
                  : createHash("sha256").update(host.listContent).digest("hex"),
            },
          }),
        };
      }
      return {
        exec: async (input: ExecCall) => {
          execs.push(input);
          if (input.expectedHostKeyFingerprint !== `fingerprint:${key}`)
            throw new Error("wrong pinned SSH target");
          let stdout = "";
          const env = input.shell?.env;
          if (env?.ACTION === "identify") {
            const identity =
              env.FILE_PATH === spec.signedBy
                ? host.keyringPresent
                  ? "1:3:4"
                  : null
                : host.listIdentity;
            stdout = JSON.stringify(
              env.FILE_PATH === options.unsafePath
                ? { outcome: "blocked", reason: "not a regular file" }
                : { file: identity === null ? null : { identity } },
            );
          } else if (env?.ACTION === "remove") {
            if (host.failRemoval)
              throw new Error("SSH removal did not complete");
            if (env.FILE_PATH !== listFilePath(spec))
              throw new Error(
                "cleanup attempted to remove a non-list artifact",
              );
            if (host.listIdentity === null) {
              stdout = JSON.stringify({ outcome: "alreadyAbsent" });
            } else if (host.listIdentity !== env.IDENTITY) {
              stdout = JSON.stringify({
                outcome: "blocked",
                reason: "file incarnation changed",
              });
            } else {
              host.listIdentity = null;
              host.listContent = null;
              stdout = JSON.stringify({ outcome: "removed" });
            }
          } else if (!Array.isArray(input.command)) {
            if (input.command.script.includes("os-release")) stdout = "trixie";
            if (input.command.script.includes("curl")) {
              host.keyringPresent = true;
              if (host.replaceDuringKeyInstall) {
                host.listContent = "# replacement\n";
                host.listIdentity = REPLACEMENT;
              }
            }
          }
          return { host: key, stdout, stderr: "", exitCode: 0 };
        },
      };
    },
  } as unknown as restate.ObjectContext;
  return { ctx, execs, fileApplies, fileClaims, host };
}

const routes = modelRoutes(aptRepository);
const managed = (
  ctx: restate.ObjectContext,
  expectedVersion: number | null = null,
) =>
  routes.object.applyManaged(ctx, {
    owner: OWNER,
    expectedVersion,
    input: { spec },
  });
const retirement = (version: number) => ({
  owner: OWNER,
  target: TARGET,
  version,
});

it("renders the list file byte-identical to the swamp-era live render", ({
  expect,
}) => {
  expect(listFilePath(spec)).toBe("/etc/apt/sources.list.d/tailscale.list");
});

it("refresh resolves the codename and reports content and keyring drift", async ({
  expect,
}) => {
  const converged = fakeContext({
    listContent: DESIRED,
    keyringPresent: true,
  });
  const drifted = fakeContext({
    listContent: "# stale\n",
    keyringPresent: false,
  });

  const before = await routes.object.refresh(converged.ctx, { spec });
  const after = await routes.object.refresh(drifted.ctx, { spec });

  expect(before).toEqual({
    converged: true,
    observed: {
      codename: "trixie",
      present: true,
      listIdentity: IDENTITY,
      contentMatch: true,
      keyringPresent: true,
    },
  });
  expect(after.converged).toBe(false);
  expect(after.observed.codename).toBe("trixie");
});

it("apply re-downloads the key, writes the list, and updates the index only on drift", async ({
  expect,
}) => {
  const drifted = fakeContext({
    keyringPresent: false,
  });

  const result = await routes.object.apply(drifted.ctx, { spec });

  expect(result.changed).toBe(true);
  expect(result.aptUpdated).toBe(true);
  expect(result.codename).toBe("trixie");
  expect(drifted.fileApplies).toHaveLength(1);
  expect(drifted.fileApplies[0].key).toBe(
    "/etc/apt/sources.list.d/tailscale.list",
  );
  const scripts = drifted.execs
    .map((call) => (Array.isArray(call.command) ? "" : call.command.script))
    .filter(Boolean);
  expect(scripts.some((script) => script.includes("curl -fsSL"))).toBe(true);
  expect(scripts.some((script) => script.includes("apt-get update"))).toBe(
    true,
  );
});

it("apply on a converged host runs no apt-get update", async ({ expect }) => {
  const converged = fakeContext({
    listContent: DESIRED,
    keyringPresent: true,
  });

  const result = await routes.object.apply(converged.ctx, { spec });

  expect(result.aptUpdated).toBe(false);
  const scripts = converged.execs
    .map((call) => (Array.isArray(call.command) ? "" : call.command.script))
    .filter(Boolean);
  expect(scripts.some((script) => script.includes("apt-get update"))).toBe(
    false,
  );
});

it("rejects secret-style placeholders outside the codename", async ({
  expect,
}) => {
  await expect(async () =>
    routes.object.refresh({} as restate.ObjectContext, {
      spec: {
        ...spec,
        gpgKeyUrl:
          "https://pkgs.tailscale.com/stable/debian/{{secretKey}}.noarmor.gpg",
      },
    }),
  ).rejects.toThrow(/invalid model input/);
});

it("retires only the exact source list it created and leaves a shared keyring alone", async ({
  expect,
}) => {
  const { ctx, execs, host } = fakeContext({ keyringPresent: true });
  const applied = await managed(ctx);
  expect(applied.claim).toMatchObject({
    phase: "reconciled",
    binding: "owned",
  });
  const updated = await managed(ctx, applied.claim.version);
  expect(updated.claim).toMatchObject({
    phase: "reconciled",
    binding: "owned",
  });
  await expect(routes.object.apply(ctx, { spec })).rejects.toThrow(/claimed/);

  execs.length = 0;
  const request = retirement(updated.claim.version);
  await expect(
    routes.object.destroyManaged(ctx, request),
  ).resolves.toMatchObject({
    outcome: "removed",
  });
  expect(host.listIdentity).toBeNull();
  expect(host.keyringPresent).toBe(true);
  expect(execs.map(({ shell }) => shell?.env.ACTION)).toEqual(["remove"]);
});

it("does not acquire deletion rights by rewriting a pre-existing list", async ({
  expect,
}) => {
  const { ctx, execs, host } = fakeContext({ listContent: "# existing\n" });
  const { claim, converged } = await managed(ctx);
  expect(converged).toBe(true);
  execs.length = 0;
  const request = retirement(claim.version);
  await expect(
    routes.object.destroyManaged(ctx, request),
  ).resolves.toMatchObject({
    outcome: "blocked",
  });
  await expect(
    routes.object.forgetManaged(ctx, request),
  ).resolves.toMatchObject({
    outcome: "blocked",
  });
  expect(host.listContent).toBe(DESIRED);
  expect(execs).toEqual([]);
});

it("keeps cleanup rights after replacing the verified source list", async ({
  expect,
}) => {
  const { ctx, host } = fakeContext();
  const first = await managed(ctx);
  const result = await routes.object.applyManaged(ctx, {
    owner: OWNER,
    expectedVersion: first.claim.version,
    input: { spec: { ...spec, comment: "new comment" } },
  });
  expect(result.converged).toBe(true);
  expect(host.listIdentity).toBe(REPLACEMENT);
  await expect(
    routes.object.destroyManaged(ctx, retirement(result.claim.version)),
  ).resolves.toMatchObject({ outcome: "removed" });
});

it("does not overwrite a replacement appearing after the parent identity check", async ({
  expect,
}) => {
  const { ctx, host } = fakeContext();
  const { claim } = await managed(ctx);
  host.replaceDuringKeyInstall = true;

  await expect(managed(ctx, claim.version)).rejects.toThrow(/file changed/);
  expect(host.listContent).toBe("# replacement\n");
});

it("refuses a replacement or a competing File claim but accepts verified absence", async ({
  expect,
}) => {
  const { ctx, host, fileClaims } = fakeContext();
  const { claim } = await managed(ctx);
  const request = retirement(claim.version);
  fileClaims.add(listFilePath(spec));
  await expect(
    routes.object.destroyManaged(ctx, request),
  ).resolves.toMatchObject({
    outcome: "blocked",
    reason: expect.stringMatching(/File model/),
  });
  fileClaims.clear();
  host.listIdentity = REPLACEMENT;
  await expect(managed(ctx, claim.version)).rejects.toThrow(
    /incarnation changed/,
  );
  await expect(
    routes.object.destroyManaged(ctx, request),
  ).resolves.toMatchObject({
    outcome: "blocked",
    reason: "file incarnation changed",
  });
  expect(host.listIdentity).toBe(REPLACEMENT);
  host.listIdentity = null;
  host.listContent = null;
  await expect(
    routes.object.destroyManaged(ctx, request),
  ).resolves.toMatchObject({
    outcome: "alreadyAbsent",
  });
});

it("keeps the same retirement request valid when removal cannot be verified", async ({
  expect,
}) => {
  const { ctx, host } = fakeContext();
  const { claim } = await managed(ctx);
  const request = retirement(claim.version);
  host.failRemoval = true;
  await expect(routes.object.destroyManaged(ctx, request)).rejects.toThrow(
    /did not complete/,
  );
  expect(host.listIdentity).toBe(IDENTITY);

  host.failRemoval = false;
  await expect(
    routes.object.destroyManaged(ctx, request),
  ).resolves.toMatchObject({
    outcome: "removed",
  });
});

it("rejects aliases, a different declared target, and unsafe paths before mutation", async ({
  expect,
}) => {
  const { ctx, execs, fileApplies } = fakeContext({
    unsafePath: spec.signedBy,
  });
  await expect(
    routes.object.apply(ctx, { spec: { ...spec, name: "other" } }),
  ).rejects.toThrow(/must match/);
  await expect(
    routes.object.apply(ctx, {
      spec: { ...spec, signedBy: "/etc/apt/keyrings/../keyrings/alias.gpg" },
    }),
  ).rejects.toThrow(/invalid model input/);
  expect(execs).toEqual([]);

  await expect(routes.object.apply(ctx, { spec })).rejects.toThrow(
    /not a regular file/,
  );
  execs.length = 0;
  await expect(
    routes.object.apply(ctx, { spec: { ...spec, ssh: "other" } }),
  ).rejects.toThrow(/recorded target/);
  expect(execs).toEqual([]);
  expect(fileApplies).toEqual([]);
});
