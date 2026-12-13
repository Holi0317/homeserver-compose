import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type * as restate from "@restatedev/restate-sdk";
import { modelRoutes } from "../lib/model.ts";
import { file, type FileSpec } from "./file.ts";

interface WriteCall {
  content: string;
}

function fakeContext(
  options: {
    digest?: string | null;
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
        exec: async () => {
          remoteReads += 1;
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

test("file refresh records observation without mutating the remote file", async () => {
  const content = "managed content\n";
  const digest = createHash("sha256").update(content).digest("hex");
  const { ctx, writes, remoteReads } = fakeContext({ digest });
  const spec: FileSpec = { ssh: "athena", content };

  const result = await routes.object.refresh(ctx, { spec });
  const readsBeforeStatus = remoteReads();
  const snapshot = await routes.object.status(ctx);

  assert.equal(result.converged, true);
  assert.equal(writes.length, 0);
  assert.equal(remoteReads(), readsBeforeStatus);
  assert.ok(snapshot);
  assert.equal(snapshot.observation?.converged, true);
  assert.equal(snapshot.observation.specDigest, snapshot.desired.specDigest);
  assert.equal(snapshot.lastApply, null);
  assert.doesNotMatch(JSON.stringify(snapshot.desired.spec), /managed content/);
});

test("file apply failure persists a redacted spec and sanitized error", async () => {
  const content = "credential=do-not-persist";
  const { ctx } = fakeContext({ writeError: true });
  const spec: FileSpec = { ssh: "athena", content };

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
