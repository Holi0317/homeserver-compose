import { createServer, type Server, type Socket } from "node:net";
import { afterEach, beforeEach, describe, it } from "vitest";
import { exec, type SshProfile } from "./ssh.ts";

/**
 * A server that accepts the connection and never speaks SSH, so the client
 * waits for the handshake and the authentication until its limit is reached.
 */
async function silentServer(
  connections: Set<Socket>,
): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
  });
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", resolve);
  await promise;
  const address = server.address();
  if (address === null || typeof address !== "object") {
    server.close();
    throw new Error("silent SSH server did not expose a TCP port");
  }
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

describe("silent SSH server", () => {
  let connections: Set<Socket>;
  let server: Server;
  let port: number;

  beforeEach(async () => {
    connections = new Set();
    ({ server, port } = await silentServer(connections));
  });

  afterEach(async () => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    for (const connection of connections) connection.destroy();
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
    await promise;
  });

  it("a connection that never authenticates fails after its limit", async ({
    expect,
  }) => {
    const started = Date.now();
    await expect(() =>
      exec(profileFor(port, 1), "true", { timeoutSec: 30 }),
    ).rejects.toThrow(
      /SSH connection to root@127\.0\.0\.1:\d+ did not complete within 1s/,
    );
    const elapsed = Date.now() - started;
    expect(
      elapsed,
      `the connection limit was not applied (waited ${elapsed}ms)`,
    ).toBeLessThan(10_000);
  });

  it("a connection that never authenticates asks for attention", async ({
    expect,
  }) => {
    await expect(() =>
      exec(profileFor(port, 1), "true", { timeoutSec: 30 }),
    ).rejects.toThrow(/the host may require interactive authentication/);
  });
});
