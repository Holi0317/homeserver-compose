import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import test from "node:test";
import { exec, type SshProfile } from "./ssh.ts";

/**
 * A server that accepts the connection and never speaks SSH, so the client
 * waits for the handshake and the authentication until its limit is reached.
 */
async function silentServer(): Promise<{ server: Server; port: number }> {
  const server = createServer(() => {
    // Accept and stay silent.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { server, port: address.port };
}

function profileFor(port: number, connectTimeoutSec: number): SshProfile {
  return {
    host: "127.0.0.1",
    port,
    user: "root",
    hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
    connectTimeoutSec,
  };
}

test("a connection that never authenticates fails after its limit", async () => {
  const { server, port } = await silentServer();
  try {
    const started = Date.now();
    await assert.rejects(
      () => exec(profileFor(port, 1), "true", { timeoutSec: 30 }),
      /SSH connection to root@127\.0\.0\.1:\d+ did not complete within 1s/,
    );
    const elapsed = Date.now() - started;
    assert.ok(
      elapsed < 10_000,
      `the connection limit was not applied (waited ${elapsed}ms)`,
    );
  } finally {
    server.close();
  }
});

test("a connection that never authenticates asks for attention", async () => {
  const { server, port } = await silentServer();
  try {
    await assert.rejects(
      () => exec(profileFor(port, 1), "true", { timeoutSec: 30 }),
      /the host may require interactive authentication/,
    );
  } finally {
    server.close();
  }
});
