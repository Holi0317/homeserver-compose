import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { expect as assert, it } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { dashboardHost } from "../../app/grafana/dashboard-host.ts";
import { sha256 } from "../../checksum.ts";
import { modelRoutes } from "../../runtime/model.ts";
import { file, FileSpecSchema, type FileSpec } from "./service.ts";

const operation = readFileSync(
  new URL("./file-operation.py", import.meta.url),
  "utf8",
);

interface ScriptRequest {
  run: { script: string; shell: string };
  env: Record<string, string>;
}

interface WriteCall {
  content: string;
  mode?: string;
  owner?: string;
  group?: string;
}

function fakeContext(
  options: {
    digest?: string | null;
    metadata?: { mode: string; owner: string; group: string };
    writeError?: boolean;
    afterWrite?: () => Promise<void>;
    key?: string;
    probeError?: boolean;
    removeError?: boolean;
  } = {},
) {
  const state = new Map<string, unknown>();
  const writes: WriteCall[] = [];
  const operations: string[] = [];
  let version = 0;
  let remoteReads = 0;
  let { digest, metadata } = options;
  const filePath = options.key ?? "/etc/example.conf";
  const scriptEnv = (request: ScriptRequest) => {
    assert(request).toMatchObject({
      run: { script: operation, shell: "python" },
      env: { FILE_PATH: filePath },
      timeoutSec: 60,
    });
    return request.env;
  };
  const ctx = {
    key: filePath,
    date: { now: async () => Date.parse("2026-12-13T00:00:00Z") },
    run: (_name: string, fn: () => unknown) => fn(),
    get: async (stateKey: string) => state.get(stateKey) ?? null,
    set: (stateKey: string, value: unknown) => state.set(stateKey, value),
    clear: (stateKey: string) => state.delete(stateKey),
    objectClient() {
      return {
        exec: async (request: ScriptRequest) => {
          const { ACTION, IDENTITY } = scriptEnv(request);
          operations.push(ACTION);
          if (ACTION === "remove") {
            if (options.removeError) throw new Error("remote removal failed");
            if (!digest)
              return { stdout: JSON.stringify({ outcome: "alreadyAbsent" }) };
            if (IDENTITY !== `1:2:${version}`) {
              return {
                stdout: JSON.stringify({
                  outcome: "blocked",
                  reason: "file incarnation changed",
                }),
              };
            }
            digest = null;
            return { stdout: JSON.stringify({ outcome: "removed" }) };
          }
          remoteReads += 1;
          if (options.probeError) throw new Error("remote inspection failed");
          return {
            stdout: JSON.stringify({
              file: digest
                ? { digest, metadata, identity: `1:2:${version}` }
                : null,
            }),
          };
        },
        pipeExec: async (
          request: ScriptRequest & { stdin: { text: string } },
        ) => {
          const { ACTION, IDENTITY, MODE, OWNER, GROUP } = scriptEnv(request);
          const content = request.stdin.text;
          assert(ACTION).toBe("write");
          assert(IDENTITY).toBe(digest ? `1:2:${version}` : "");
          operations.push(ACTION);
          writes.push({ content, mode: MODE, owner: OWNER, group: GROUP });
          if (options.writeError)
            throw new Error(`upload failed while sending ${content}`);
          digest = sha256(content);
          metadata = { mode: MODE, owner: OWNER, group: GROUP };
          await options.afterWrite?.();
          return {
            stdout: JSON.stringify({ file: { identity: `1:2:${++version}` } }),
          };
        },
      };
    },
  } as unknown as restate.ObjectContext;
  return {
    ctx,
    writes,
    operations,
    replace: () => {
      version++;
    },
    remoteReads: () => remoteReads,
  };
}

const routes = modelRoutes(file);
const filesRoot = resolve(import.meta.dirname, "../../../files");

it.for([
  "",
  "/etc/passwd",
  "C:/Windows/win.ini",
  "C:win.ini",
  "\\\\server\\share\\file",
  "../package.json",
  "grafana/../host-overview.json",
  "grafana\\..\\package.json",
  "grafana/\0file",
])("rejects invalid file source %j at parse time", (sourcePath, { expect }) => {
  expect(() =>
    FileSpecSchema.parse({ owner: "0", group: "0", sourcePath }),
  ).toThrow();
});

it("requires exactly one source of file content", ({ expect }) => {
  const metadata = { owner: "0", group: "0" };
  expect(FileSpecSchema.safeParse(metadata).success).toBe(false);
  expect(
    FileSpecSchema.safeParse({
      ...metadata,
      content: "",
      sourcePath: "grafana/host-overview.json",
    }).success,
  ).toBe(false);
});

it("rejects a source symlink that resolves outside files/", async ({
  expect,
}) => {
  const dir = await mkdtemp(join(filesRoot, ".file-test-"));
  try {
    await symlink(resolve(filesRoot, "../package.json"), join(dir, "escape"));
    const spec: FileSpec = {
      owner: "0",
      group: "0",
      sourcePath: relative(filesRoot, join(dir, "escape")),
    };
    const { ctx, remoteReads } = fakeContext();
    await expect(routes.object.refresh(ctx, { spec })).rejects.toThrow(
      "File source must be inside files/",
    );
    expect(remoteReads()).toBe(0);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it.for([
  ["grafana", "File source is not a regular file"],
  ["grafana/no-such-file.json", "Cannot resolve file source"],
])(
  "rejects unreadable file source %j without touching SSH",
  async ([sourcePath, message], { expect }) => {
    const { ctx, remoteReads } = fakeContext();
    const spec: FileSpec = { owner: "0", group: "0", sourcePath };
    await expect(routes.object.apply(ctx, { spec })).rejects.toThrow(message);
    expect(remoteReads()).toBe(0);
  },
);

it("converges the Grafana dashboard with the checked-in bytes", async ({
  expect,
}) => {
  const bytes = await readFile(join(filesRoot, "grafana/host-overview.json"));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const { ctx, writes } = fakeContext();
  const { spec } = dashboardHost;

  expect(await routes.object.apply(ctx, { spec })).toMatchObject({
    changed: true,
    digest,
  });
  expect(writes).toEqual([
    expect.objectContaining({ content: bytes.toString("utf8"), mode: "0644" }),
  ]);
  expect(await routes.object.refresh(ctx, { spec })).toMatchObject({
    converged: true,
    observed: { digest },
  });
  expect(await routes.object.apply(ctx, { spec })).toMatchObject({
    changed: false,
    digest,
  });
  expect(writes).toHaveLength(1);
  const snapshot = await routes.object.status(ctx);
  expect(snapshot?.desired.spec).toMatchObject({
    sourcePath: "grafana/host-overview.json",
    contentDigest: digest,
  });
  expect(snapshot?.desired.spec).not.toHaveProperty("content");
});

it("uploads the terminfo source as exact stdin text", async ({ expect }) => {
  const sourcePath = "terminfo/xterm-ghostty";
  const content = await readFile(join(filesRoot, sourcePath), "utf8");
  const { ctx, writes, operations } = fakeContext();
  await routes.object.apply(ctx, {
    spec: { sourcePath, owner: "0", group: "0" },
  });
  expect(writes.map((write) => write.content)).toEqual([content]);
  expect(operations.slice(0, 3)).toEqual(["probe", "write", "probe"]);
});

it("observes new source bytes only on the next invocation", async ({
  expect,
}) => {
  const dir = await mkdtemp(join(filesRoot, ".file-test-"));
  try {
    const path = join(dir, "source");
    const original = "\uFEFForiginal\r\n";
    await writeFile(path, original);
    const { ctx } = fakeContext({
      afterWrite: () => writeFile(path, "updated\n"),
    });
    const spec: FileSpec = {
      owner: "0",
      group: "0",
      sourcePath: relative(filesRoot, path),
    };
    expect(await routes.object.apply(ctx, { spec })).toMatchObject({
      changed: true,
      digest: sha256(original),
    });
    const applied = await routes.object.status(ctx);
    expect(applied?.observation?.converged).toBe(true);

    expect(await routes.object.refresh(ctx, { spec })).toMatchObject({
      converged: false,
    });
    const refreshed = await routes.object.status(ctx);
    expect(refreshed?.desired.specDigest).not.toBe(applied?.desired.specDigest);
    expect(refreshed?.desired.spec).toMatchObject({
      contentDigest: sha256("updated\n"),
    });

    await writeFile(path, Buffer.from([0xff]));
    await expect(routes.object.refresh(ctx, { spec })).rejects.toThrow(
      "File source is not UTF-8",
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

it("redacts uploaded path-source content from a failed apply snapshot", async ({
  expect,
}) => {
  const { ctx } = fakeContext({ writeError: true });
  const { spec } = dashboardHost;
  await expect(routes.object.apply(ctx, { spec })).rejects.toThrow(
    "upload failed",
  );
  const snapshot = await routes.object.status(ctx);
  expect(snapshot?.lastApply?.error).toBe(
    "upload failed while sending [redacted]",
  );
});

it("file refresh records observation without mutating the remote file", async ({
  expect,
}) => {
  const content = "managed content\n";
  const digest = sha256(content);
  const { ctx, writes, remoteReads } = fakeContext({
    digest,
    metadata: { mode: "644", owner: "0", group: "0" },
  });
  const spec: FileSpec = { ssh: "athena", content, owner: "0", group: "0" };

  const result = await routes.object.refresh(ctx, { spec });
  const readsBeforeStatus = remoteReads();
  const snapshot = await routes.object.status(ctx);

  expect(result.converged).toBe(true);
  expect(writes).toHaveLength(0);
  expect(remoteReads()).toBe(readsBeforeStatus);
  expect(snapshot?.observation?.converged).toBe(true);
  expect(snapshot?.observation?.specDigest).toBe(snapshot?.desired.specDigest);
  expect(snapshot?.lastApply).toBeNull();
  expect(JSON.stringify(snapshot?.desired.spec)).not.toMatch(/managed content/);
});

it("file apply failure persists a redacted spec and sanitized error", async ({
  expect,
}) => {
  const content = "credential=do-not-persist";
  const { ctx } = fakeContext({ writeError: true });
  const spec: FileSpec = { ssh: "athena", content, owner: "0", group: "0" };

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

it("file apply corrects metadata drift even when content matches", async ({
  expect,
}) => {
  const content = "managed content\n";
  const digest = sha256(content);
  const { ctx, writes } = fakeContext({
    digest,
    metadata: { mode: "600", owner: "0", group: "0" },
  });
  const spec: FileSpec = {
    ssh: "athena",
    content,
    mode: "0644",
    owner: "65534",
    group: "65534",
  };

  const before = await routes.object.refresh(ctx, { spec });
  const applied = await routes.object.apply(ctx, { spec });

  expect(before.converged).toBe(false);
  expect(applied.changed).toBe(true);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({
    mode: "0644",
    owner: "65534",
    group: "65534",
  });
});

const managedSpec = { content: "secret file contents", owner: "0", group: "0" };

it("a parent cannot overwrite a file that appeared after observing absence", async ({
  expect,
}) => {
  const { ctx, writes } = fakeContext({
    digest: sha256("a successor"),
    metadata: { mode: "644", owner: "0", group: "0" },
  });
  await expect(
    routes.object.apply(ctx, {
      spec: managedSpec,
      expectedIdentity: null,
    }),
  ).rejects.toThrow(/file incarnation changed/);
  expect(writes).toEqual([]);
});

it("retires a created file without content and cannot delete a successor on retry", async ({
  expect,
}) => {
  const { ctx, operations } = fakeContext();
  const owner = "WorkflowOne";
  const input = { spec: managedSpec };
  const { claim } = await routes.object.applyManaged(ctx, {
    owner,
    expectedVersion: null,
    input,
  });
  expect(claim.binding).toBe("owned");
  expect(JSON.stringify(await routes.object.status(ctx))).not.toContain(
    managedSpec.content,
  );
  const request = { owner, target: claim.target, version: claim.version };
  const receipt = await routes.object.destroyManaged(ctx, request);
  expect(receipt.outcome).toBe("removed");
  const successor = await routes.object.applyManaged(ctx, {
    owner: "WorkflowTwo",
    expectedVersion: null,
    input,
  });
  await expect(routes.object.destroyManaged(ctx, request)).resolves.toEqual(
    receipt,
  );
  expect(operations.filter((action) => action === "remove")).toHaveLength(1);
  expect(await routes.object.ownershipStatus(ctx)).toEqual(successor.claim);
});

it("keeps existing files unowned and keeps claims on replacement or removal failure", async ({
  expect,
}) => {
  const owner = "WorkflowOne";
  const input = { spec: managedSpec };
  const existing = fakeContext({
    digest: sha256(managedSpec.content),
    metadata: { mode: "644", owner: "0", group: "0" },
  });
  const old = await routes.object.applyManaged(existing.ctx, {
    owner,
    expectedVersion: null,
    input,
  });
  expect(old.claim.binding).toBe("unknown");
  const { ctx, replace } = fakeContext({ removeError: true });
  const { claim } = await routes.object.applyManaged(ctx, {
    owner,
    expectedVersion: null,
    input,
  });
  const request = { owner, target: claim.target, version: claim.version };
  await expect(routes.object.destroyManaged(ctx, request)).rejects.toThrow(
    /remote removal failed/,
  );
  replace();
  await expect(
    routes.object.applyManaged(ctx, {
      owner,
      expectedVersion: claim.version,
      input,
    }),
  ).rejects.toThrow(/incarnation changed/);
  expect(await routes.object.ownershipStatus(ctx)).toEqual(claim);
});

it("propagates an uncertain probe without writing", async ({ expect }) => {
  const { ctx, writes } = fakeContext({ probeError: true });
  await expect(routes.object.apply(ctx, { spec: managedSpec })).rejects.toThrow(
    /remote inspection failed/,
  );
  expect(writes).toHaveLength(0);
});

it("the remote helper rejects aliases and symlinks and verifies exact removal", async ({
  expect,
}) => {
  const temp = await mkdtemp(join(filesRoot, ".file-test-"));
  const dir = await realpath(temp);
  const filePath = join(dir, "target");
  const script = new URL("./file-operation.py", import.meta.url).pathname;
  const run = (action: string, path: string, identity = "", input = "") => {
    const result = spawnSync("python3", [script], {
      env: {
        ...process.env,
        ACTION: action,
        FILE_PATH: path,
        IDENTITY: identity,
        MODE: "0600",
        OWNER: String(process.getuid!()),
        GROUP: String(process.getgid!()),
      },
      input,
      encoding: "utf8",
    });
    if (result.status !== 0)
      throw new Error(result.stderr, { cause: result.error });
    return JSON.parse(result.stdout);
  };
  try {
    await symlink(filePath, join(dir, "alias"));
    await symlink(dir, join(dir, "parent"));
    expect(run("probe", `${dir}/./target`)).toMatchObject({
      outcome: "blocked",
    });
    expect(run("probe", join(dir, "alias"))).toMatchObject({
      outcome: "blocked",
    });
    expect(run("probe", join(dir, "parent", "target"))).toMatchObject({
      outcome: "blocked",
    });
    expect(run("remove", filePath)).toEqual({ outcome: "alreadyAbsent" });
    const created = run("write", filePath, "", "new contents");
    expect(await readFile(filePath, "utf8")).toBe("new contents");
    expect(run("write", filePath, "", "cannot overwrite")).toMatchObject({
      outcome: "blocked",
    });
    await writeFile(filePath, "changed");
    expect(run("remove", filePath, created.file.identity)).toMatchObject({
      outcome: "blocked",
    });
    const current = run("probe", filePath);
    expect(run("remove", filePath, current.file.identity)).toEqual({
      outcome: "removed",
    });
    expect(run("probe", filePath)).toEqual({ file: null });
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});
