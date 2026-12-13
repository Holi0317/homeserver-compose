import assert from "node:assert/strict";
import test from "node:test";
import type * as restate from "@restatedev/restate-sdk";
import { modelRoutes } from "../../lib/model.ts";
import { shlexQuote } from "../../lib/ssh.ts";
import { file } from "../file.ts";
import {
  serviceUnitFor,
  systemdUnit,
  SystemdUnitSpecSchema,
  unitFilePath,
  type SystemdUnitSpec,
} from "./unit.ts";

interface ExecCall {
  command: string;
  sudo?: boolean;
}

interface FileCall {
  key: string;
  spec: unknown;
}

function fakeContext(
  options: {
    fileChanged?: boolean;
    fileError?: boolean;
    exec?: (command: string) => { stdout?: string; exitCode?: number };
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
              const content = SystemdUnitSpecSchema.parse(input.spec).content;
              throw new Error(`upload failed for ${content}`);
            }
            return { changed: options.fileChanged ?? false, digest: "digest" };
          },
        };
      }
      return {
        exec: async (input: ExecCall) => {
          commands.push({ command: input.command, sudo: input.sudo });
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

test("unit names resolve to their real system source paths", () => {
  assert.equal(
    unitFilePath("httpbin.container"),
    "/etc/containers/systemd/httpbin.container",
  );
  assert.equal(
    unitFilePath("tailscale-serve.service"),
    "/etc/systemd/system/tailscale-serve.service",
  );
  assert.equal(
    unitFilePath("/srv/example.container"),
    "/srv/example.container",
  );
  assert.equal(serviceUnitFor("httpbin.container"), "httpbin.service");
});

test("quadlet apply converges enablement and running state without content drift", async () => {
  const { ctx, commands, files } = fakeContext({ fileChanged: false });
  const spec: SystemdUnitSpec = {
    ssh: "athena",
    sudo: true,
    enabled: true,
    state: "running",
    content: "[Install]\nWantedBy=multi-user.target\n",
  };

  const result = await routes.object.apply(ctx, {
    spec,
  });

  assert.deepEqual(result, { changed: false, action: null });
  assert.deepEqual(files, [
    {
      key: "/etc/containers/systemd/httpbin.container",
      spec: { ssh: "athena", content: spec.content, sudo: true },
    },
  ]);
  assert.deepEqual(
    commands.map((call) => call.command),
    [
      `install -d -m 0755 ${shlexQuote("/etc/containers/systemd")}`,
      "systemctl daemon-reload",
      `install -d -m 0755 ${shlexQuote("/etc/systemd/system/multi-user.target.wants")} && ln -sfn ${shlexQuote("/run/systemd/generator/httpbin.service")} ${shlexQuote("/etc/systemd/system/multi-user.target.wants/httpbin.service")}`,
      `systemctl start ${shlexQuote("httpbin.service")}`,
      `cat ${shlexQuote("/etc/containers/systemd/httpbin.container")}`,
      `systemctl show ${shlexQuote("httpbin.service")} --property=LoadState,ActiveState,UnitFileState`,
      `test -L ${shlexQuote("/etc/systemd/system/multi-user.target.wants/httpbin.service")}`,
    ],
  );
});

test("unit refresh includes declared enablement and active state", async () => {
  const content = "[Service]\nType=oneshot\n";
  const spec: SystemdUnitSpec = {
    content,
    enabled: true,
    state: "running",
  };
  const converged = fakeContext({
    exec: (command) => {
      if (command.startsWith("cat ")) return { stdout: content };
      if (command.startsWith("test ")) return { exitCode: 0 };
      return {
        stdout:
          "LoadState=loaded\nActiveState=active\nUnitFileState=generated\n",
      };
    },
  });
  const drifted = fakeContext({
    exec: (command) => {
      if (command.startsWith("cat ")) return { stdout: content };
      if (command.startsWith("test ")) return { exitCode: 1 };
      return {
        stdout:
          "LoadState=loaded\nActiveState=inactive\nUnitFileState=generated\n",
      };
    },
  });

  const before = await routes.object.refresh(converged.ctx, { spec });
  const after = await routes.object.refresh(drifted.ctx, { spec });

  assert.equal(before.converged, true);
  assert.equal(after.converged, false);
});

test("unit snapshots redact content and sanitize nested apply failures", async () => {
  const content = "[Service]\nEnvironment=SECRET=do-not-persist\n";
  const spec: SystemdUnitSpec = { content };
  const { ctx } = fakeContext({ fileError: true });

  await assert.rejects(
    () => routes.object.apply(ctx, { spec }),
    /do-not-persist/,
  );

  const snapshot = await routes.object.status(ctx);
  assert.ok(snapshot);
  const safeSpec: unknown = snapshot.desired.spec;
  assert.ok(safeSpec && typeof safeSpec === "object");
  assert.equal("content" in safeSpec, false);
  assert.ok("contentDigest" in safeSpec);
  assert.match(String(safeSpec.contentDigest), /^[a-f0-9]{64}$/);
  assert.equal(snapshot.observation, null);
  assert.equal(snapshot.lastApply?.status, "failed");
  assert.match(snapshot.lastApply.error ?? "", /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(snapshot), /do-not-persist/);
});
