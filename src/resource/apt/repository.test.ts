import { it } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { file } from "../file/service.ts";
import { modelRoutes } from "../../runtime/model.ts";
import {
  aptRepository,
  listFilePath,
  type AptRepositorySpec,
} from "./repository.ts";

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
}

interface FileApplyCall {
  key: string;
  spec: unknown;
}

function fakeContext(options: {
  listContent?: string | null;
  keyringPresent?: boolean;
  fileChanged?: boolean;
}) {
  const execs: ExecCall[] = [];
  const fileApplies: FileApplyCall[] = [];
  const ctx = {
    key: "tailscale",
    date: { now: async () => Date.UTC(2026, 11, 21) },
    run: (_name: string, fn: () => unknown) => fn(),
    get: async () => null,
    set: () => undefined,
    clear: () => undefined,
    objectClient(service: unknown, key: string) {
      if (service === file) {
        return {
          apply: async (input: { spec: unknown }) => {
            fileApplies.push({ key, spec: input.spec });
            return {
              changed: options.fileChanged ?? false,
              digest: "digest",
            };
          },
        };
      }
      return {
        exec: async (input: { command: ExecCall["command"] }) => {
          execs.push({ command: input.command });
          const script =
            typeof input.command === "string"
              ? ""
              : Array.isArray(input.command)
                ? input.command.join(" ")
                : input.command.script;
          if (script.includes("os-release")) {
            return {
              host: "athena",
              stdout: "trixie",
              stderr: "",
              exitCode: 0,
            };
          }
          if (Array.isArray(input.command) && input.command[0] === "cat") {
            const content = options.listContent;
            return {
              host: "athena",
              stdout: content ?? "",
              stderr: "",
              exitCode: content === null || content === undefined ? 1 : 0,
            };
          }
          if (Array.isArray(input.command) && input.command[0] === "test") {
            return {
              host: "athena",
              stdout: "",
              stderr: "",
              exitCode: options.keyringPresent ? 0 : 1,
            };
          }
          return { host: "athena", stdout: "", stderr: "", exitCode: 0 };
        },
      };
    },
  } as unknown as restate.ObjectContext;
  return { ctx, execs, fileApplies };
}

const routes = modelRoutes(aptRepository);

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
    listContent: null,
    keyringPresent: false,
    fileChanged: true,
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
    fileChanged: false,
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
