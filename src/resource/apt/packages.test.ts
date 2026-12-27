import { it } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { modelRoutes } from "../../runtime/model.ts";
import { aptPackages, type AptPackagesSpec } from "./packages.ts";

interface ScriptCall {
  script: string;
  env?: Record<string, string>;
  expectedHostKeyFingerprint?: string;
}

function fakeContext(...outputs: string[][]) {
  const scripts: ScriptCall[] = [];
  const state = new Map<string, unknown>();
  const ctx = {
    key: "athena",
    date: { now: async () => Date.UTC(2026, 11, 21) },
    run: (_name: string, fn: () => unknown) => fn(),
    get: async (name: string) => state.get(name) ?? null,
    set: (name: string, value: unknown) => state.set(name, value),
    clear: (name: string) => state.delete(name),
    objectClient() {
      return {
        exec: async (input: {
          command: { script: string };
          shell?: { env?: Record<string, string> };
          expectedHostKeyFingerprint?: string;
        }) => {
          scripts.push({
            script: input.command.script,
            env: input.shell?.env,
            expectedHostKeyFingerprint: input.expectedHostKeyFingerprint,
          });
          const output = outputs[scripts.length - 1];
          if (!output) throw new Error("Unexpected package command");
          return {
            host: "athena.example",
            stdout: output.join("\n"),
            stderr: "",
            exitCode: 0,
          };
        },
      };
    },
  } as unknown as restate.ObjectContext;
  return { ctx, scripts };
}

const routes = modelRoutes(aptPackages);

const spec: AptPackagesSpec = {
  ssh: "athena",
  packages: ["podman", "cifs-utils"],
};

it("refresh reports the installed set as converged without apt commands", async ({
  expect,
}) => {
  const { ctx, scripts } = fakeContext([]);

  const result = await routes.object.refresh(ctx, { spec });

  expect(result).toEqual({ converged: true, observed: { missing: [] } });
  expect(scripts).toHaveLength(1);
  expect(scripts[0].script).toContain("dpkg-query -W -f='${Status}'");
  expect(scripts[0].script).not.toContain("podman");
  expect(scripts[0].env).toEqual({ PACKAGES: "podman cifs-utils" });
});

it("apply installs only the missing packages and journals their names", async ({
  expect,
}) => {
  const { ctx, scripts } = fakeContext(
    ["podman", "cifs-utils"],
    ["cifs-utils"],
    [],
  );

  const result = await routes.object.apply(ctx, { spec });

  expect(result).toEqual({ changed: true, installed: ["cifs-utils"] });
  // Probe, locked recheck/install, and post-apply refresh.
  expect(scripts).toHaveLength(3);
  expect(scripts[1].env).toEqual({
    PACKAGES: "podman cifs-utils",
    DEBIAN_FRONTEND: "noninteractive",
  });
});

it("reports no change when another install satisfied the set while waiting", async ({
  expect,
}) => {
  const { ctx } = fakeContext(["cifs-utils"], [], []);

  const result = await routes.object.apply(ctx, { spec });

  expect(result).toEqual({ changed: false, installed: [] });
});

it("apply is a no-op when every package is installed", async ({ expect }) => {
  const { ctx, scripts } = fakeContext([], []);

  const result = await routes.object.apply(ctx, { spec });

  expect(result).toEqual({ changed: false, installed: [] });
  // probe plus the post-apply refresh probe, never an apt command
  expect(scripts).toHaveLength(2);
  expect(scripts.every((call) => call.script.includes("dpkg-query"))).toBe(
    true,
  );
});

it("a managed package set can only be forgotten and retirement does not contact SSH", async ({
  expect,
}) => {
  const { ctx, scripts } = fakeContext([], []);
  const owner = "MachineBootstrap";
  const applied = await routes.object.applyManaged(ctx, {
    owner,
    expectedVersion: null,
    input: { spec },
  });
  const { target, version } = applied.claim;
  const request = { owner, target, version };
  expect(applied).toMatchObject({
    result: { changed: false, installed: [] },
    converged: true,
    claim: { owner, binding: "external", phase: "reconciled" },
  });
  await expect(routes.object.apply(ctx, { spec })).rejects.toThrow(/claimed/);
  await expect(
    routes.object.destroyManaged(ctx, request),
  ).resolves.toMatchObject({
    outcome: "blocked",
  });
  await expect(routes.object.forgetManaged(ctx, request)).resolves.toEqual({
    ...request,
    action: "forget",
    outcome: "forgotten",
  });
  expect(await routes.object.status(ctx)).toBeNull();
  expect(await routes.object.ownershipStatus(ctx)).toBeNull();
  expect(scripts).toHaveLength(2);
  expect(
    scripts.map((call) => `ssh:${call.expectedHostKeyFingerprint}`),
  ).toEqual([target, target]);
});
