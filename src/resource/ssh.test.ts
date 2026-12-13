import assert from "node:assert/strict";
import test from "node:test";
import type * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import { createSshProfileRegistry } from "../config/ssh.ts";
import { modelRoutes } from "../lib/model.ts";
import type { SshProfile, SshRunOptions, SshTransport } from "../lib/ssh.ts";
import { createSshModel } from "./ssh.ts";

const FINGERPRINT = `SHA256:${"A".repeat(43)}`;

const PROFILE: SshProfile = {
  host: "athena.example",
  port: 22,
  user: "root",
  hostKeyFingerprint: FINGERPRINT,
  connectTimeoutSec: 30,
};

/** One recorded transport call. */
interface RecordedCall {
  kind: "exec" | "pipe" | "writeFile" | "probe";
  profile: SshProfile;
  command?: string;
  localPrefix?: string;
  path?: string;
  content?: string;
  options: SshRunOptions & { mode?: string; timeoutSec?: number };
}

/** A transport that records its calls and answers with fixed results. */
function fakeTransport(
  result: { stdout?: string; stderr?: string; exitCode?: number | null } = {},
): { transport: SshTransport; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const answer = {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    exitCode: result.exitCode ?? 0,
  };
  const transport: SshTransport = {
    exec: async (profile, command, options) => {
      calls.push({ kind: "exec", profile, command, options });
      return answer;
    },
    pipe: async (profile, localPrefix, remoteCommand, options) => {
      calls.push({
        kind: "pipe",
        profile,
        localPrefix,
        command: remoteCommand,
        options,
      });
      return answer;
    },
    writeFile: async (profile, path, content, options) => {
      calls.push({ kind: "writeFile", profile, path, content, options });
    },
    probe: async (profile) => {
      calls.push({ kind: "probe", profile, options: {} });
    },
  };
  return { transport, calls };
}

/** A registry that knows the test profile. */
function testRegistry() {
  return createSshProfileRegistry({
    defaultProfile: "athena",
    profiles: [{ name: "athena", ...PROFILE }],
  });
}

/** Minimal object context: the model needs the key and `run`. */
function fakeContext(key: string): restate.ObjectContext {
  const run = async (nameOrAction: unknown, maybeAction?: unknown) => {
    const action =
      typeof nameOrAction === "function" ? nameOrAction : maybeAction;
    return await (action as () => unknown)();
  };
  return { key, run } as unknown as restate.ObjectContext;
}

/**
 * The SDK marks every registered handler with its concurrency kind: 1 is
 * exclusive, 2 is shared.
 */
function handlerKind(handler: unknown): number {
  const marker = Object.getOwnPropertySymbols(handler as object).find(
    (symbol) => symbol.description === "Handler",
  );
  assert.ok(marker, "the handler carries no concurrency marker");
  const kind = (handler as Record<symbol, { kind: number }>)[marker].kind;
  return kind;
}

test("exec runs the command against the resolved profile", async () => {
  const { transport, calls } = fakeTransport({ stdout: "sg-athena\n" });
  const { ssh } = createSshModel(transport, testRegistry());
  const routes = modelRoutes(ssh);

  const result = await routes.object.exec(fakeContext("athena"), {
    spec: { profile: "athena" },
    command: "hostname",
  });

  assert.deepEqual(result, {
    host: "athena.example",
    stdout: "sg-athena\n",
    stderr: "",
    exitCode: 0,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "exec");
  assert.equal(calls[0].command, "hostname");
  assert.deepEqual(calls[0].profile, PROFILE);
});

test("exec passes the privilege and timeout options through", async () => {
  const { transport, calls } = fakeTransport();
  const { ssh } = createSshModel(transport, testRegistry());

  await modelRoutes(ssh).object.exec(fakeContext("athena"), {
    spec: { profile: "athena" },
    command: "systemctl daemon-reload",
    sudo: true,
    timeoutSec: 120,
  });

  assert.equal(calls[0].options.sudo, true);
  assert.equal(calls[0].options.timeoutSec, 120);
});

test("exec fails when the command exits non-zero", async () => {
  const { transport } = fakeTransport({ exitCode: 1, stderr: "boom" });
  const { ssh } = createSshModel(transport, testRegistry());

  await assert.rejects(
    () =>
      modelRoutes(ssh).object.exec(fakeContext("athena"), {
        spec: { profile: "athena" },
        command: "false",
      }),
    /command failed \(exit 1\)/,
  );
});

test("exec accepts an explicitly allowed exit code", async () => {
  const { transport } = fakeTransport({ exitCode: 1, stdout: "not-found" });
  const { ssh } = createSshModel(transport, testRegistry());

  const result = await modelRoutes(ssh).object.exec(fakeContext("athena"), {
    spec: { profile: "athena" },
    command: "systemctl is-active caddy",
    okExitCodes: "any",
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, "not-found");
});

test("writeFile hands the content, the mode and the privilege to the transport", async () => {
  const { transport, calls } = fakeTransport();
  const { ssh } = createSshModel(transport, testRegistry());

  await modelRoutes(ssh).object.writeFile(fakeContext("athena"), {
    spec: { profile: "athena" },
    path: "/etc/example.conf",
    content: "hello\n",
    mode: "0644",
    sudo: true,
  });

  assert.equal(calls[0].kind, "writeFile");
  assert.equal(calls[0].path, "/etc/example.conf");
  assert.equal(calls[0].content, "hello\n");
  assert.equal(calls[0].options.mode, "0644");
  assert.equal(calls[0].options.sudo, true);
});

test("pipeExec pipes a local command into the remote one", async () => {
  const { transport, calls } = fakeTransport({ stdout: "secret-id" });
  const { ssh } = createSshModel(transport, testRegistry());

  const result = await modelRoutes(ssh).object.pipeExec(fakeContext("athena"), {
    spec: { profile: "athena" },
    localPrefix: "op read reference",
    command: "podman secret create -",
  });

  assert.equal(result.stdout, "secret-id");
  assert.equal(calls[0].kind, "pipe");
  assert.equal(calls[0].localPrefix, "op read reference");
  assert.equal(calls[0].command, "podman secret create -");
});

test("an unknown profile fails permanently", async () => {
  const { transport } = fakeTransport();
  const { ssh } = createSshModel(transport, testRegistry());

  await assert.rejects(
    () =>
      modelRoutes(ssh).object.exec(fakeContext("athena"), {
        spec: { profile: "uranus" },
        command: "hostname",
      }),
    TerminalError,
  );
});

test("the remote methods are registered as shared handlers", () => {
  const { transport } = fakeTransport();
  const { ssh } = createSshModel(transport, testRegistry());
  const routes = modelRoutes(ssh);

  assert.equal(handlerKind(routes.object.exec), 2);
  assert.equal(handlerKind(routes.object.pipeExec), 2);
  assert.equal(handlerKind(routes.object.writeFile), 2);
  assert.equal(handlerKind(routes.object.refresh), 1);
  assert.equal(handlerKind(routes.object.apply), 1);
  assert.equal(handlerKind(routes.object.status), 2);
});
