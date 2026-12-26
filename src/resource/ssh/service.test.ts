import { it } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import type * as z from "zod";
import { modelRoutes } from "../../runtime/model.ts";
import { createSshProfileRegistry } from "./profiles.ts";
import type {
  LocalProducer,
  RemoteCommand,
  SshProfile,
  SshRunOptions,
  SshTransport,
} from "./transport.ts";
import { createSshModel, type SshExecArgsSchema } from "./service.ts";

const FINGERPRINT = `SHA256:${"A".repeat(43)}`;

const PROFILE: SshProfile = {
  host: "athena.example",
  port: 22,
  user: "root",
  hostKeyFingerprint: FINGERPRINT,
  connectTimeoutSec: 30,
  sudo: false,
};

/** One recorded transport call. */
interface RecordedCall {
  kind: "exec" | "pipe" | "writeFile" | "probe";
  profile: SshProfile;
  command?: RemoteCommand;
  localPrefix?: LocalProducer;
  path?: string;
  content?: string;
  options: SshRunOptions & {
    mode?: string;
    owner?: string;
    group?: string;
    timeoutSec?: number;
  };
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
function fakeContext(
  key: string,
  journal: unknown[] = [],
): restate.ObjectContext {
  const run = async (nameOrAction: unknown, maybeAction?: unknown) => {
    const action =
      typeof nameOrAction === "function" ? nameOrAction : maybeAction;
    try {
      const result = await (action as () => unknown)();
      journal.push(result);
      return result;
    } catch (error) {
      journal.push(String(error));
      throw error;
    }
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
  if (!marker) throw new Error("the handler carries no concurrency marker");
  const kind = (handler as Record<symbol, { kind: number }>)[marker].kind;
  return kind;
}

it("exec runs the command against the resolved profile", async ({ expect }) => {
  const { transport, calls } = fakeTransport({ stdout: "sg-athena\n" });
  const { ssh } = createSshModel(transport, testRegistry());
  const routes = modelRoutes(ssh);

  const result = await routes.object.exec(fakeContext("athena"), {
    spec: { profile: "athena" },
    command: ["hostname"],
  });

  expect(result).toEqual({
    host: "athena.example",
    stdout: "sg-athena\n",
    stderr: "",
    exitCode: 0,
  });
  expect(calls.length).toBe(1);
  expect(calls[0].kind).toBe("exec");
  expect(calls[0].command).toEqual(["hostname"]);
  expect(calls[0].profile).toEqual(PROFILE);
});

it("exec does not run on a remapped SSH profile", async ({ expect }) => {
  const { transport, calls } = fakeTransport({ stdout: "sg-athena\n" });
  const { ssh } = createSshModel(transport, testRegistry());
  const routes = modelRoutes(ssh);
  await expect(
    routes.object.exec(fakeContext("athena"), {
      spec: { profile: "athena" },
      command: ["hostname"],
      expectedHostKeyFingerprint: `SHA256:${"B".repeat(43)}`,
    }),
  ).rejects.toThrow(/no longer resolves to the expected host/);
  expect(calls).toHaveLength(0);
  await expect(
    routes.object.exec(fakeContext("athena"), {
      spec: { profile: "athena" },
      command: ["hostname"],
      expectedHostKeyFingerprint: FINGERPRINT,
    }),
  ).resolves.toMatchObject({ stdout: "sg-athena\n" });
});

it("exec passes the timeout option through", async ({ expect }) => {
  const { transport, calls } = fakeTransport();
  const { ssh } = createSshModel(transport, testRegistry());

  await modelRoutes(ssh).object.exec(fakeContext("athena"), {
    spec: { profile: "athena" },
    command: ["systemctl", "daemon-reload"],
    timeoutSec: 120,
  });

  expect(calls[0].options.timeoutSec).toBe(120);
});

it("exec refuses a sudo argument: the profile decides the privilege", async ({
  expect,
}) => {
  const { transport, calls } = fakeTransport();
  const { ssh } = createSshModel(transport, testRegistry());

  await expect(() =>
    modelRoutes(ssh).object.exec(fakeContext("athena"), {
      spec: { profile: "athena" },
      command: ["hostname"],
      sudo: true,
    } as unknown as { spec: { profile: string } } & z.input<
      typeof SshExecArgsSchema
    >),
  ).rejects.toThrow(/invalid model input/);
  expect(calls.length).toBe(0);
});

it("exec fails when the command exits non-zero", async ({ expect }) => {
  const { transport } = fakeTransport({ exitCode: 1, stderr: "boom" });
  const { ssh } = createSshModel(transport, testRegistry());

  await expect(() =>
    modelRoutes(ssh).object.exec(fakeContext("athena"), {
      spec: { profile: "athena" },
      command: ["false"],
    }),
  ).rejects.toThrow(/command failed \(exit 1\)/);
});

it("exec accepts an explicitly allowed exit code", async ({ expect }) => {
  const { transport } = fakeTransport({ exitCode: 1, stdout: "not-found" });
  const { ssh } = createSshModel(transport, testRegistry());

  const result = await modelRoutes(ssh).object.exec(fakeContext("athena"), {
    spec: { profile: "athena" },
    command: ["systemctl", "is-active", "caddy"],
    okExitCodes: "any",
  });

  expect(result.exitCode).toBe(1);
  expect(result.stdout).toBe("not-found");
});

it("writeFile hands the content and the mode to the transport", async ({
  expect,
}) => {
  const { transport, calls } = fakeTransport();
  const { ssh } = createSshModel(transport, testRegistry());

  await modelRoutes(ssh).object.writeFile(fakeContext("athena"), {
    spec: { profile: "athena" },
    path: "/etc/example.conf",
    content: "hello\n",
    mode: "0644",
    owner: "65534",
    group: "65534",
  });

  expect(calls[0].kind).toBe("writeFile");
  expect(calls[0].path).toBe("/etc/example.conf");
  expect(calls[0].content).toBe("hello\n");
  expect(calls[0].options.mode).toBe("0644");
  expect(calls[0].options.owner).toBe("65534");
  expect(calls[0].options.group).toBe("65534");
});

it("pipeExec pipes a local command into the remote one", async ({ expect }) => {
  const { transport, calls } = fakeTransport({ stdout: "secret-id" });
  const { ssh } = createSshModel(transport, testRegistry());

  const result = await modelRoutes(ssh).object.pipeExec(fakeContext("athena"), {
    spec: { profile: "athena" },
    localPrefix: { argv: ["op", "read", "--", "reference"] },
    command: ["podman", "secret", "create", "-"],
  });

  expect(result.stdout).toBe("secret-id");
  expect(calls[0].kind).toBe("pipe");
  expect(calls[0].localPrefix).toEqual({
    argv: ["op", "read", "--", "reference"],
  });
  expect(calls[0].command).toEqual(["podman", "secret", "create", "-"]);
});

it("pipeExec does not open a producer on a remapped SSH profile", async ({
  expect,
}) => {
  const { transport, calls } = fakeTransport();
  const { ssh } = createSshModel(transport, testRegistry());
  await expect(
    modelRoutes(ssh).object.pipeExec(fakeContext("athena"), {
      spec: { profile: "athena" },
      localPrefix: { text: "contents" },
      command: ["cat"],
      expectedHostKeyFingerprint: `SHA256:${"B".repeat(43)}`,
    }),
  ).rejects.toThrow(/no longer resolves to the expected host/);
  expect(calls).toHaveLength(0);
});

it("pipes a logical secret without journaling echoed bytes", async ({
  expect,
}) => {
  const { transport, calls } = fakeTransport({
    stdout: "id\nfake-secret-value",
    stderr: "fake-secret-value",
  });
  const { ssh } = createSshModel(transport, testRegistry(), {
    resolve: async () => "fake-secret-\r\nvalue\n",
    verify: async () => undefined,
  });
  const journal: unknown[] = [];
  const result = await modelRoutes(ssh).object.pipeExec(
    fakeContext("athena", journal),
    {
      spec: { profile: "athena" },
      localPrefix: { secretRef: "podman.example", stripNewlines: true },
      command: ["podman", "secret", "create", "-"],
    },
  );

  expect(calls[0].localPrefix).toEqual({ text: "fake-secret-value" });
  expect(result.stdout).toBe("id\n[redacted]");
  expect(JSON.stringify(journal)).not.toContain("fake-secret-value");
});

it("hides secret-bearing transport exceptions from the journal", async ({
  expect,
}) => {
  const { transport } = fakeTransport();
  transport.pipe = async () => {
    throw new Error("broken pipe with fake-secret-value");
  };
  const { ssh } = createSshModel(transport, testRegistry(), {
    resolve: async () => "fake-secret-value",
    verify: async () => undefined,
  });
  const journal: unknown[] = [];
  await expect(
    modelRoutes(ssh).object.pipeExec(fakeContext("athena", journal), {
      spec: { profile: "athena" },
      localPrefix: {
        text: "{{secret:password}}",
        secretReferences: { password: "valkey.admin-password" },
      },
      command: ["valkey-cli", "ping"],
    }),
  ).rejects.toThrow("Secret-bearing SSH command failed");
  expect(JSON.stringify(journal)).not.toContain("fake-secret-value");
});

it("renders a file inside SSH without journaling its failed write", async ({
  expect,
}) => {
  const { transport } = fakeTransport();
  const writes: string[] = [];
  transport.writeFile = async (_profile, _path, content) => {
    writes.push(content);
    throw new Error(`Failed to write ${content}`);
  };
  const { ssh } = createSshModel(transport, testRegistry(), {
    resolve: async () => "fake-secret-value",
    verify: async () => undefined,
  });
  const journal: unknown[] = [];
  await expect(
    modelRoutes(ssh).object.writeFile(fakeContext("athena", journal), {
      spec: { profile: "athena" },
      path: "/etc/example.conf",
      content: "password={{secret:password}}\n",
      secretReferences: { password: "storage.password" },
    }),
  ).rejects.toThrow("Secret-bearing SSH file write failed");
  expect(writes).toEqual(["password=fake-secret-value\n"]);
  expect(JSON.stringify(journal)).not.toContain("fake-secret-value");
});

it("an unknown profile fails permanently", async ({ expect }) => {
  const { transport } = fakeTransport();
  const { ssh } = createSshModel(transport, testRegistry());

  await expect(() =>
    modelRoutes(ssh).object.exec(fakeContext("athena"), {
      spec: { profile: "uranus" },
      command: ["hostname"],
    }),
  ).rejects.toThrow(TerminalError);
});

it("the remote methods are registered as shared handlers", ({ expect }) => {
  const { transport } = fakeTransport();
  const { ssh } = createSshModel(transport, testRegistry());
  const routes = modelRoutes(ssh);

  expect(handlerKind(routes.object.exec)).toBe(2);
  expect(handlerKind(routes.object.pipeExec)).toBe(2);
  expect(handlerKind(routes.object.writeFile)).toBe(2);
  expect(handlerKind(routes.object.refresh)).toBe(1);
  expect(handlerKind(routes.object.apply)).toBe(1);
  expect(handlerKind(routes.object.status)).toBe(2);
});
