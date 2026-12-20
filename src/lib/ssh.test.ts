import { createServer, type Server, type Socket } from "node:net";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { Server as SshServer, utils, type Connection } from "ssh2";
import {
  exec,
  execLocal,
  pipeIntoSsh,
  writeFile,
  type SshProfile,
} from "./ssh.ts";

/**
 * The subset of the ssh2 server-side SFTP stream that the fake server
 * responds to. SFTPv3 status codes used below: 0 is OK, 4 is FAILURE.
 */
interface SftpTestStream {
  handle(id: number, handle: Buffer): void;
  status(id: number, code: number): void;
  on(
    event: "OPEN",
    listener: (id: number, filename: string, pflags: number) => void,
  ): void;
  on(
    event: "WRITE",
    listener: (
      id: number,
      handle: Buffer,
      offset: number,
      data: Buffer,
    ) => void,
  ): void;
  on(event: "CLOSE", listener: (id: number, handle: Buffer) => void): void;
}

/**
 * Quote a word and wrap argv in a shell invocation the way the transport
 * does, so a test can compare against the exact recorded command.
 */
function shlexInvocation(argv: string[]): string {
  const quote = (value: string): string =>
    `'${value.replaceAll("'", `'\\''`)}'`;
  const script = `exec ${argv.map(quote).join(" ")}`;
  return `${quote("/bin/sh")} -c ${quote(script)}`;
}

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
 * A server that records the commands it receives and runs them through
 * /bin/sh, so a test can see the exact string the transport sent.
 *
 * With `recordOnly` the commands are recorded and exit 0 without running, and
 * SFTP writes are kept in memory instead of touching the filesystem; this is
 * for commands that only make sense on the target host (chown to another
 * user, paths under /etc).
 */
async function commandServer(options: { recordOnly?: boolean } = {}): Promise<{
  profile: SshProfile;
  commands: string[];
  staged: Map<string, Buffer>;
  close: () => void;
}> {
  const recordOnly = options.recordOnly ?? false;
  const staged = new Map<string, Buffer>();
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
          if (recordOnly) {
            stream.exit(0);
            stream.end();
            return;
          }
          const child = spawn("/bin/sh", ["-c", info.command]);
          stream.pipe(child.stdin);
          child.stdout.pipe(stream, { end: false });
          child.stderr.pipe(stream.stderr, { end: false });
          child.on("close", (code) => {
            stream.exit(code ?? 1);
            stream.end();
          });
        });
        session.on("sftp", (acceptSftp) => {
          const sftp = acceptSftp() as unknown as SftpTestStream;
          // SFTPv3 status codes: SSH_FX_OK and SSH_FX_FAILURE.
          const OK = 0;
          const FAILURE = 4;
          const entries = new Map<
            string,
            { filename: string; fd?: number; chunks: Array<[number, Buffer]> }
          >();
          let nextHandle = 0;
          sftp.on("OPEN", (id, filename) => {
            try {
              const handle = String(nextHandle++);
              entries.set(handle, {
                filename,
                fd: recordOnly ? undefined : openSync(filename, "w"),
                chunks: [],
              });
              sftp.handle(id, Buffer.from(handle));
            } catch {
              sftp.status(id, FAILURE);
            }
          });
          sftp.on("WRITE", (id, handle, offset, data) => {
            const entry = entries.get(String(handle));
            if (entry === undefined) {
              sftp.status(id, FAILURE);
              return;
            }
            if (entry.fd === undefined) entry.chunks.push([offset, data]);
            else writeSync(entry.fd, data, 0, data.length, offset);
            sftp.status(id, OK);
          });
          sftp.on("CLOSE", (id, handle) => {
            const entry = entries.get(String(handle));
            if (entry !== undefined) {
              if (entry.fd !== undefined) closeSync(entry.fd);
              else
                staged.set(
                  entry.filename,
                  Buffer.concat(
                    entry.chunks
                      .sort(([a], [b]) => a - b)
                      .map(([, data]) => data),
                  ),
                );
              entries.delete(String(handle));
            }
            sftp.status(id, OK);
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
    staged,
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

describe("writeFile", () => {
  it("stages over SFTP and installs the file with its metadata", async ({
    expect,
  }) => {
    const server = await commandServer();
    try {
      const dest = join(mkdtempSync(join(tmpdir(), "lab-ssh-")), "dest.conf");
      await writeFile(server.profile, dest, "managed content\n", {
        mode: "0640",
      });
      expect(readFileSync(dest, "utf8")).toBe("managed content\n");
      expect(statSync(dest).mode & 0o7777).toBe(0o640);
      expect(server.commands).toHaveLength(2);
      const staging =
        server.commands[1].match(/(\/tmp\/lab-upload-[0-9a-f]{8})/)?.[1] ?? "";
      expect(staging).toMatch(/^\/tmp\/lab-upload-[0-9a-f]{8}$/);
      expect(server.commands[0]).toBe(
        shlexInvocation(["install", "-m", "0640", "--", staging, dest]),
      );
      expect(server.commands[1]).toBe(
        shlexInvocation(["rm", "-f", "--", staging]),
      );
      expect(existsSync(staging)).toBe(false);
    } finally {
      server.close();
    }
  });

  it("carries a setgid mode, owner, and group into the install", async ({
    expect,
  }) => {
    const server = await commandServer({ recordOnly: true });
    try {
      await writeFile(server.profile, "/etc/lab-test.conf", "content\n", {
        mode: "2755",
        owner: "0",
        group: "0",
      });
      const staging =
        server.commands[1].match(/(\/tmp\/lab-upload-[0-9a-f]{8})/)?.[1] ?? "";
      expect(staging).toMatch(/^\/tmp\/lab-upload-[0-9a-f]{8}$/);
      expect(server.commands[0]).toBe(
        shlexInvocation([
          "install",
          "-m",
          "2755",
          "-o",
          "0",
          "-g",
          "0",
          "--",
          staging,
          "/etc/lab-test.conf",
        ]),
      );
      expect(server.staged.get(staging ?? "")?.toString("utf8")).toBe(
        "content\n",
      );
    } finally {
      server.close();
    }
  });
});
