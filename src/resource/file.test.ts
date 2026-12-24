import { createHash } from "node:crypto";
import { it } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { modelRoutes } from "../lib/model.ts";
import { file, type FileSpec } from "./file.ts";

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
  } = {},
) {
  const state = new Map<string, unknown>();
  const writes: WriteCall[] = [];
  let remoteReads = 0;
  const ctx = {
    key: "/etc/example.conf",
    date: { now: async () => Date.parse("2026-12-13T00:00:00Z") },
    get: async (stateKey: string) => state.get(stateKey) ?? null,
    set: (stateKey: string, value: unknown) => state.set(stateKey, value),
    clear: (stateKey: string) => state.delete(stateKey),
    objectClient() {
      return {
        exec: async (input: { command: string[] }) => {
          remoteReads += 1;
          if (input.command[0] === "stat") {
            return {
              stdout: options.metadata
                ? `${options.metadata.mode} ${options.metadata.owner} ${options.metadata.group}\n`
                : "",
              stderr: "",
              exitCode: options.metadata ? 0 : 1,
            };
          }
          return {
            stdout: options.digest
              ? `${options.digest}  /etc/example.conf\n`
              : "",
            stderr: "",
            exitCode: options.digest ? 0 : 1,
          };
        },
        writeFile: async (input: WriteCall) => {
          writes.push(input);
          if (options.writeError) {
            throw new Error(`upload failed while sending ${input.content}`);
          }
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
