import { it } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { TerminalError } from "@restatedev/restate-sdk";
import type * as z from "zod";
import { modelRoutes } from "../../runtime/model.ts";
import { createSshProfileRegistry } from "./profiles.ts";
import type {
  RemoteCommand,
  SshProfile,
  SshRunOptions,
  SshTransport,
} from "./transport.ts";
import {
  createSshModel,
  type SshExecArgsSchema,
  SshPipeArgsSchema,
} from "./service.ts";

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
  stdin?: string;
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
    exitCode: result.exitCode === undefined ? 0 : result.exitCode,
  };
  const transport: SshTransport = {
    exec: async (profile, command, options) => {
      calls.push({ kind: "exec", profile, command, options });
      return answer;
    },
    pipe: async (profile, stdin, remoteCommand, options) => {
      calls.push({
        kind: "pipe",
        profile,
        stdin,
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

it("pipes literal text without altering newlines or command output", async ({
  expect,
}) => {
  const { transport, calls } = fakeTransport({
    stdout: "result\n",
    stderr: "notice\n",
  });
  const { ssh } = createSshModel(transport, testRegistry());
  const text = "literal\r\n\n";
  const result = await modelRoutes(ssh).object.pipeExec(fakeContext("athena"), {
    spec: { profile: "athena" },
    localPrefix: { text },
    command: ["cat"],
  });

  expect(calls[0].stdin).toBe(text);
  expect(result).toMatchObject({ stdout: "result\n", stderr: "notice\n" });
});

it("pipeExec does not resolve secrets on a remapped SSH profile", async ({
  expect,
}) => {
  const { transport, calls } = fakeTransport();
  const lookups: string[] = [];
  const { ssh } = createSshModel(transport, testRegistry(), {
    resolve: async (ref) => {
      lookups.push(ref);
      return "fake-secret-value";
    },
    verify: async () => undefined,
  });
  await expect(
    modelRoutes(ssh).object.pipeExec(fakeContext("athena"), {
      spec: { profile: "athena" },
      localPrefix: { secretRef: "podman/example" },
      command: ["cat"],
      expectedHostKeyFingerprint: `SHA256:${"B".repeat(43)}`,
    }),
  ).rejects.toThrow(/no longer resolves to the expected host/);
  expect(lookups).toEqual([]);
  expect(calls).toHaveLength(0);
});

it("rejects a local argv producer as SSH stdin", ({ expect }) => {
  const result = SshPipeArgsSchema.safeParse({
    localPrefix: { argv: ["op", "read", "--", "reference"] },
    command: ["cat"],
  });
  expect(result.success).toBe(false);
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
      localPrefix: { secretRef: "podman/example", stripNewlines: true },
      command: ["podman", "secret", "create", "-"],
    },
  );

  expect(calls[0].stdin).toBe("fake-secret-value");
  expect(result.stdout).toBe("id\n[redacted]");
  expect(result.stderr).toBe("");
  expect(JSON.stringify(journal)).not.toContain("fake-secret-value");
});

it.for([7, null])(
  "keeps failed secret command output out of the journal (exit %s)",
  async (exitCode, { expect }) => {
    const admin = "fake-admin-sentinel\r\n";
    const password = "fake-user-sentinel\n";
    const { transport, calls } = fakeTransport({
      stdout: `partial output: ${admin}${password}`,
      stderr: `diagnostic: ${password}`,
      exitCode,
    });
    const { ssh } = createSshModel(transport, testRegistry(), {
      resolve: async (ref) =>
        ref === "valkey/admin-password" ? admin : password,
      verify: async () => undefined,
    });
    const journal: unknown[] = [];
    await expect(
      modelRoutes(ssh).object.pipeExec(fakeContext("athena", journal), {
        spec: { profile: "athena" },
        localPrefix: {
          text: "{{secret:admin}}\0{{secret:password}}",
          secretReferences: {
            admin: "valkey/admin-password",
            password: "valkey/user-password",
          },
        },
        command: ["valkey-cli", "ping"],
      }),
    ).rejects.toThrow(exitCode === null ? "timeout/kill" : "exit 7");
    expect(calls[0].stdin).toBe(`${admin}\0${password}`);
    expect(journal.at(-1)).toEqual({ exitCode, stdout: "", stderr: "" });
  },
);

it("hides secret store exceptions before journaling or opening SSH", async ({
  expect,
}) => {
  const { transport, calls } = fakeTransport();
  const { ssh } = createSshModel(transport, testRegistry(), {
    resolve: async () => {
      throw new Error("provider failed with fake-secret-value");
    },
    verify: async () => undefined,
  });
  const journal: unknown[] = [];
  await expect(
    modelRoutes(ssh).object.pipeExec(fakeContext("athena", journal), {
      spec: { profile: "athena" },
      localPrefix: { secretRef: "podman/example" },
      command: ["cat"],
    }),
  ).rejects.toThrow("Unable to resolve SSH stdin secret (podman/example)");
  expect(JSON.stringify(journal)).not.toContain("fake-secret-value");
  expect(calls).toEqual([]);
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
        secretReferences: { password: "valkey/admin-password" },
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
      secretReferences: { password: "storage/password" },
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
