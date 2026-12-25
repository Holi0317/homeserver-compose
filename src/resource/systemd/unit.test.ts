import { it } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { modelRoutes } from "../../runtime/model.ts";
import { file, FileSpecSchema } from "../file/service.ts";
import {
  serviceUnitFor,
  systemdUnit,
  unitFilePath,
  type SystemdUnitSpec,
} from "./unit.ts";

interface ExecCall {
  command: string[];
}

interface FileCall {
  key: string;
  spec: unknown;
}

function fakeContext(
  options: {
    fileChanged?: boolean;
    fileError?: boolean;
    exec?: (command: string[]) => { stdout?: string; exitCode?: number };
  } = {},
) {
  const commands: ExecCall[] = [];
  const files: FileCall[] = [];
  const state = new Map<string, unknown>();
  const ctx = {
    key: "httpbin.container",
    date: { now: async () => Date.UTC(2026, 0, 1) },
    get: async (name: string) => state.get(name) ?? null,
    set: (name: string, value: unknown) => state.set(name, value),
    clear: (name: string) => state.delete(name),
    objectClient(service: unknown, key: string) {
      if (service === file) {
        return {
          apply: async (input: { spec: unknown }) => {
            files.push({ key, spec: input.spec });
            if (options.fileError) {
              const spec = FileSpecSchema.parse(input.spec);
              throw new Error(
                `upload failed for ${"content" in spec ? spec.content : spec.sourcePath}`,
              );
            }
            return { changed: options.fileChanged ?? false, digest: "digest" };
          },
        };
      }
      return {
        exec: async (input: ExecCall) => {
          commands.push({ command: input.command });
          const result = options.exec?.(input.command) ?? {};
          return {
            host: "athena.example",
            stdout: result.stdout ?? "",
            stderr: "",
            exitCode: result.exitCode ?? 0,
          };
        },
      };
    },
  } as unknown as restate.ObjectContext;
  return { ctx, commands, files };
}

const routes = modelRoutes(systemdUnit);

it("unit names resolve to their real system source paths", ({ expect }) => {
  expect(unitFilePath("httpbin.container")).toBe(
    "/etc/containers/systemd/httpbin.container",
  );
  expect(unitFilePath("tailscale-serve.service")).toBe(
    "/etc/systemd/system/tailscale-serve.service",
  );
  expect(unitFilePath("/srv/example.container")).toBe("/srv/example.container");
  expect(serviceUnitFor("httpbin.container")).toBe("httpbin.service");
  expect(serviceUnitFor("srv-persistent.mount")).toBe("srv-persistent.mount");
  expect(serviceUnitFor("podman-image-prune.timer")).toBe(
    "podman-image-prune.timer",
  );
  expect(serviceUnitFor("bare-name")).toBe("bare-name.service");
});

it("quadlet apply converges enablement and running state without content drift", async ({
  expect,
}) => {
  const { ctx, commands, files } = fakeContext({ fileChanged: false });
  const spec: SystemdUnitSpec = {
    ssh: "athena",
    enabled: true,
    state: "running",
    content: "[Install]\nWantedBy=multi-user.target\n",
  };

  const result = await routes.object.apply(ctx, {
    spec,
  });

  expect(result).toEqual({ changed: false, action: null });
  expect(files).toEqual([
    {
      key: "/etc/containers/systemd/httpbin.container",
      spec: {
        ssh: "athena",
        content: spec.content,
        mode: "0644",
        owner: "0",
        group: "0",
      },
    },
  ]);
  expect(commands.map((call) => call.command)).toEqual([
    ["install", "-d", "-m", "0755", "/etc/containers/systemd"],
    ["systemctl", "daemon-reload"],
    [
      "install",
      "-d",
      "-m",
      "0755",
      "/etc/systemd/system/multi-user.target.wants",
    ],
    [
      "ln",
      "-sfn",
      "/run/systemd/generator/httpbin.service",
      "/etc/systemd/system/multi-user.target.wants/httpbin.service",
    ],
    ["systemctl", "start", "httpbin.service"],
    ["cat", "/etc/containers/systemd/httpbin.container"],
    [
      "systemctl",
      "show",
      "httpbin.service",
      "--property=LoadState,ActiveState,UnitFileState",
    ],
    [
      "test",
      "-L",
      "/etc/systemd/system/multi-user.target.wants/httpbin.service",
    ],
  ]);
});

it("unit refresh includes declared enablement and active state", async ({
  expect,
}) => {
  const content = "[Service]\nType=oneshot\n";
  const spec: SystemdUnitSpec = {
    content,
    enabled: true,
    state: "running",
  };
  const converged = fakeContext({
    exec: (command) => {
      if (command[0] === "cat") return { stdout: content };
      if (command[0] === "test") return { exitCode: 0 };
      return {
        stdout:
          "LoadState=loaded\nActiveState=active\nUnitFileState=generated\n",
      };
    },
  });
  const drifted = fakeContext({
    exec: (command) => {
      if (command[0] === "cat") return { stdout: content };
      if (command[0] === "test") return { exitCode: 1 };
      return {
        stdout:
          "LoadState=loaded\nActiveState=inactive\nUnitFileState=generated\n",
      };
    },
  });

  const before = await routes.object.refresh(converged.ctx, { spec });
  const after = await routes.object.refresh(drifted.ctx, { spec });

  expect(before.converged).toBe(true);
  expect(after.converged).toBe(false);
});

it("unit snapshots redact content and sanitize nested apply failures", async ({
  expect,
}) => {
  const content = "[Service]\nEnvironment=SECRET=do-not-persist\n";
  const spec: SystemdUnitSpec = { content };
  const { ctx } = fakeContext({ fileError: true });

  await expect(() => routes.object.apply(ctx, { spec })).rejects.toThrow(
    /do-not-persist/,
  );

  const snapshot = await routes.object.status(ctx);
  const safeSpec: unknown = snapshot?.desired.spec;
  expect(safeSpec).toBeTypeOf("object");
  expect(safeSpec).not.toHaveProperty("content");
  expect(safeSpec).toHaveProperty(
    "contentDigest",
    expect.stringMatching(/^[a-f0-9]{64}$/),
  );
  expect(snapshot?.observation).toBeNull();
  expect(snapshot?.lastApply?.status).toBe("failed");
  expect(snapshot?.lastApply?.error ?? "").toMatch(/\[redacted\]/);
  expect(JSON.stringify(snapshot)).not.toMatch(/do-not-persist/);
});
