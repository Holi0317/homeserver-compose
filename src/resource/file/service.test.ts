import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { it } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { dashboardHost } from "../../app/grafana/dashboard-host.ts";
import { modelRoutes } from "../../runtime/model.ts";
import { file, FileSpecSchema, type FileSpec } from "./service.ts";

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
  } = {},
) {
  const state = new Map<string, unknown>();
  const writes: WriteCall[] = [];
  let remoteReads = 0;
  let { digest, metadata } = options;
  const ctx = {
    key: "/etc/example.conf",
    date: { now: async () => Date.parse("2026-12-13T00:00:00Z") },
    run: (_name: string, fn: () => unknown) => fn(),
    get: async (stateKey: string) => state.get(stateKey) ?? null,
    set: (stateKey: string, value: unknown) => state.set(stateKey, value),
    clear: (stateKey: string) => state.delete(stateKey),
    objectClient() {
      return {
        exec: async (input: { command: string[] }) => {
          remoteReads += 1;
          if (input.command[0] === "stat") {
            return {
              stdout: metadata
                ? `${metadata.mode} ${metadata.owner} ${metadata.group}\n`
                : "",
              stderr: "",
              exitCode: metadata ? 0 : 1,
            };
          }
          return {
            stdout: digest ? `${digest}  /etc/example.conf\n` : "",
            stderr: "",
            exitCode: digest ? 0 : 1,
          };
        },
        writeFile: async (input: WriteCall) => {
          writes.push(input);
          if (options.writeError) {
            throw new Error(`upload failed while sending ${input.content}`);
          }
          digest = createHash("sha256").update(input.content).digest("hex");
          metadata = {
            mode: input.mode ?? "644",
            owner: input.owner ?? "0",
            group: input.group ?? "0",
          };
          await options.afterWrite?.();
        },
      };
    },
  } as unknown as restate.ObjectContext;
  return {
    ctx,
    writes,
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

  expect(await routes.object.apply(ctx, { spec })).toEqual({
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
  expect(await routes.object.apply(ctx, { spec })).toEqual({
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
    expect(await routes.object.apply(ctx, { spec })).toEqual({
      changed: true,
      digest: createHash("sha256").update(original).digest("hex"),
    });
    const applied = await routes.object.status(ctx);
    expect(applied?.observation?.converged).toBe(true);

    expect(await routes.object.refresh(ctx, { spec })).toMatchObject({
      converged: false,
    });
    const refreshed = await routes.object.status(ctx);
    expect(refreshed?.desired.specDigest).not.toBe(applied?.desired.specDigest);
    expect(refreshed?.desired.spec).toMatchObject({
      contentDigest: createHash("sha256").update("updated\n").digest("hex"),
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
  const digest = createHash("sha256").update(content).digest("hex");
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
  const digest = createHash("sha256").update(content).digest("hex");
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
