import { createServer, type Server, type Socket } from "node:net";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, it } from "vitest";
import { Server as SshServer, utils, type Connection } from "ssh2";
import { exec, execLocal, pipeIntoSsh, type SshProfile } from "./ssh.ts";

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
    sudo: false,
  };
}

/**
 * A server that runs the command it receives and records it.
 *
 * The recorded command is the exact string the transport sent, so a test can
 * see whether the profile wrapped the invocation.
 */
async function commandServer(): Promise<{
  profile: SshProfile;
  commands: string[];
  close: () => void;
}> {
  const hostKey = utils.generateKeyPairSync("ed25519").private;
  const parsed = utils.parseKey(hostKey);
  if (parsed instanceof Error || Array.isArray(parsed))
    throw new Error("invalid test key");
  const fingerprint = createHash("sha256")
    .update(parsed.getPublicSSH())
    .digest("base64")
    .replace(/=+$/, "");
  const commands: string[] = [];
  const clients = new Set<Connection>();
  const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
    clients.add(client);
    client.on("close", () => clients.delete(client));
    client.on("error", () => {});
    client.on("authentication", (ctx) => ctx.accept());
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _reject, info) => {
          commands.push(info.command);
          const stream = acceptExec();
          const child = spawn("/bin/sh", ["-c", info.command]);
          stream.pipe(child.stdin);
          child.stdout.pipe(stream, { end: false });
          child.stderr.pipe(stream.stderr, { end: false });
          child.on("close", (code) => {
            stream.exit(code ?? 1);
            stream.end();
          });
        });
      });
    });
  });
  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", resolve);
  await promise;
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("missing address");
  return {
    profile: {
      ...profileFor(address.port, 1),
      hostKeyFingerprint: `SHA256:${fingerprint}`,
    },
    commands,
    close: () => {
      for (const client of clients) client.end();
      server.close();
    },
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
      exec(profileFor(port, 1), ["true"], { timeoutSec: 30 }),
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
      exec(profileFor(port, 1), ["true"], { timeoutSec: 30 }),
    ).rejects.toThrow(/the host may require interactive authentication/);
  });
});

describe("privilege", () => {
  it("the profile decides whether the command runs privileged", async ({
    expect,
  }) => {
    const server = await commandServer();
    try {
      await exec(server.profile, ["hostname"]);
      expect(server.commands[0]).not.toMatch(/^sudo /);

      await exec({ ...server.profile, sudo: true }, ["hostname"]);
      expect(server.commands[1]).toMatch(/^sudo -n /);
    } finally {
      server.close();
    }
  });
});

it("passes hostile local arguments literally without a shell", async ({
  expect,
}) => {
  const value = "$(echo injected); 'quoted' $HOME";
  const result = await execLocal([
    process.execPath,
    "-e",
    "process.stdout.write(process.argv[1])",
    value,
  ]);
  expect(result.stdout).toBe(value);
  expect(result.exitCode).toBe(0);
});

it("encodes remote argv literally and fails when a producer fails", async ({
  expect,
}) => {
  const server = await commandServer();
  const profile = server.profile;
  try {
    const value = "quote' $(echo injected) ; --";
    const result = await exec(profile, ["printf", "%s", value]);
    expect(result.stdout).toBe(value);
    const scripted = await exec(
      profile,
      { script: 'printf "%s" "$INPUT"' },
      { shell: { env: { INPUT: value } } },
    );
    expect(scripted.stdout).toBe(value);
    const streamed = await pipeIntoSsh(
      profile,
      {
        argv: [process.execPath, "-e", "process.stdout.write('a\\r\\nb\\n')"],
        stripNewlines: true,
      },
      ["cat"],
    );
    expect(streamed.stdout).toBe("ab");
    await expect(
      pipeIntoSsh(
        profile,
        { argv: [process.execPath, "-e", "process.exit(7)"] },
        ["cat"],
      ),
    ).rejects.toThrow(/Local producer failed/);
  } finally {
    server.close();
  }
});
