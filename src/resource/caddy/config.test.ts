import type * as restate from "@restatedev/restate-sdk";
import { it } from "vitest";
import { modelRoutes } from "../../runtime/model.ts";
import { file } from "../file/service.ts";
import {
  caddyConfig,
  type CaddyConfigSpec,
  type CaddyDeployStatus,
} from "./config.ts";

interface ExecResult {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}

const DIGEST = "a".repeat(64);

function fakeContext(execResults: ExecResult[] = []) {
  const commands: string[][] = [];
  const state = new Map<string, unknown>();
  state.set("config/current", {
    digest: DIGEST,
    json: "{}\n",
    siteNames: [],
  });
  const ctx = {
    key: "ingress",
    date: { now: async () => Date.parse("2026-12-13T00:00:00Z") },
    get: async (name: string) => state.get(name) ?? null,
    set: (name: string, value: unknown) => state.set(name, value),
    clear: (name: string) => state.delete(name),
    run: async (fn: () => unknown) => await fn(),
    objectClient(service: unknown) {
      if (service === file) {
        return { apply: async () => ({ changed: true }) };
      }
      return {
        exec: async (input: { command: string[] }) => {
          commands.push(input.command);
          const result = execResults[commands.length - 1] ?? {};
          return {
            host: "athena.example",
            stdout: result.stdout ?? "",
            stderr: result.stderr ?? "",
            exitCode: result.exitCode ?? 0,
          };
        },
      };
    },
  } as unknown as restate.ObjectContext;
  return { ctx, commands, state };
}

const routes = modelRoutes(caddyConfig);
const spec: CaddyConfigSpec = {
  ssh: "athena",
  inventory: { sites: [] },
};

it("aborts config apply when the Caddy service cannot be inspected", async ({
  expect,
}) => {
  const { ctx, commands } = fakeContext([
    { exitCode: 1, stderr: "systemd unavailable" },
  ]);

  await expect(() => routes.object.apply(ctx, { spec })).rejects.toThrow(
    /Failed to inspect Caddy service caddy.service: systemd unavailable/,
  );
  expect(commands).toHaveLength(1);
});

it("reports a rollback reload failure together with the apply failure", async ({
  expect,
}) => {
  const remoteDigest = "b".repeat(64);
  const { ctx, commands } = fakeContext([
    { stdout: "loaded\n" },
    {},
    {},
    {},
    {},
    {},
    {},
    { stdout: `${remoteDigest}  /srv/persistent/caddy/config/caddy.json\n` },
    {},
    { exitCode: 1, stderr: "reload failed" },
    {},
  ]);

  await expect(() => routes.object.apply(ctx, { spec })).rejects.toThrow(
    /apply failed and rollback failed:.*Rollback reload failed: reload failed/s,
  );
  expect(commands).toHaveLength(11);
});

it("records the candidate path after a validated apply and reload", async ({
  expect,
}) => {
  const { ctx, state } = fakeContext([
    { stdout: "loaded\n" },
    {},
    {},
    {},
    {},
    {},
    {},
    { stdout: `${DIGEST}  /srv/persistent/caddy/config/caddy.json\n` },
    {},
    { stdout: `${DIGEST}  /srv/persistent/caddy/config/caddy.json\n` },
    { stdout: "loaded\n" },
  ]);

  const result: CaddyDeployStatus = await routes.object.apply(ctx, { spec });

  expect(result).toMatchObject({
    digest: DIGEST,
    remoteDigest: DIGEST,
    candidatePath: "/srv/persistent/caddy/config/caddy.json.next",
    rolledBack: false,
  });
  expect(state.get("deployment/current")).toEqual(result);
});

it("passes paths and service names as individual arguments when refreshing", async ({
  expect,
}) => {
  const { ctx, commands } = fakeContext([
    { stdout: `${DIGEST}  /srv/caddy config/caddy.json\n` },
    { stdout: "loaded\n" },
  ]);

  await routes.object.refresh(ctx, {
    spec: {
      ...spec,
      configDirectory: "/srv/caddy config",
      serviceName: "caddy-instance.service",
    },
  });

  expect(commands).toEqual([
    ["sha256sum", "/srv/caddy config/caddy.json"],
    [
      "systemctl",
      "show",
      "caddy-instance.service",
      "--property=LoadState",
      "--value",
    ],
  ]);
});

it("omits enabled sites without an exposure from render metadata", async ({
  expect,
}) => {
  const { ctx } = fakeContext();
  const renderSpec: CaddyConfigSpec = {
    ...spec,
    inventory: {
      sites: [
        { name: "metadata-only", enabled: true },
        {
          name: "exposed",
          enabled: true,
          tailnet: {
            host: "exposed.tail351aa.ts.net",
            upstreams: [{ name: "exposed", port: 8080 }],
          },
        },
        {
          name: "disabled",
          enabled: false,
          tailnet: {
            host: "disabled.tail351aa.ts.net",
            upstreams: [{ name: "disabled", port: 8080 }],
          },
        },
      ],
    },
  };

  const result = await routes.object.render(ctx, { spec: renderSpec });

  expect(result.siteNames).toEqual(["exposed"]);
});
