import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createSshProfileRegistry,
  loadSshConfig,
  loadSshProfileRegistry,
} from "./ssh.ts";

/** Write a configuration file in a temporary directory. */
function configFile(content: string): string {
  const directory = mkdtempSync(join(tmpdir(), "ssh-config-"));
  const path = join(directory, "ssh.yaml");
  writeFileSync(path, content, "utf8");
  return path;
}

const validConfig = `
defaultProfile: athena
profiles:
  - name: athena
    host: athena.example
    port: 22
    user: root
    hostKeyFingerprint: SHA256:${"A".repeat(43)}
`;

test("the shipped configuration names a default profile", () => {
  const config = loadSshConfig();
  const registry = loadSshProfileRegistry();

  assert.equal(config.defaultProfile, "athena");
  assert.equal(registry.defaultName(), "athena");
  assert.ok(registry.names().includes("athena"));
});

test("a profile resolves to its connection details", () => {
  const registry = createSshProfileRegistry({
    defaultProfile: "athena",
    profiles: [
      {
        name: "athena",
        host: "athena.example",
        port: 2222,
        user: "root",
        hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
      },
    ],
  });

  assert.deepEqual(registry.resolve(), {
    host: "athena.example",
    port: 2222,
    user: "root",
    hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
    connectTimeoutSec: 30,
  });
  assert.deepEqual(registry.resolve("athena"), registry.resolve());
});

test("a profile may shorten the connection window", () => {
  const registry = createSshProfileRegistry({
    defaultProfile: "athena",
    profiles: [
      {
        name: "athena",
        host: "athena.example",
        port: 22,
        user: "root",
        hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
        connectTimeoutSec: 5,
      },
    ],
  });

  assert.equal(registry.resolve().connectTimeoutSec, 5);
});

test("an unknown profile names the configured profiles", () => {
  const registry = createSshProfileRegistry({
    defaultProfile: "athena",
    profiles: [
      {
        name: "athena",
        host: "athena.example",
        port: 22,
        user: "root",
        hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
      },
    ],
  });

  assert.throws(
    () => registry.resolve("uranus"),
    /unknown SSH profile 'uranus'/,
  );
  assert.throws(() => registry.resolve("uranus"), /athena/);
});

test("a configuration without the default profile is rejected", () => {
  assert.throws(
    () =>
      createSshProfileRegistry({
        defaultProfile: "missing",
        profiles: [
          {
            name: "athena",
            host: "athena.example",
            port: 22,
            user: "root",
            hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
          },
        ],
      }),
    /default SSH profile 'missing' is not configured/,
  );
});

test("a duplicated profile name is rejected", () => {
  const profile = {
    name: "athena",
    host: "athena.example",
    port: 22,
    user: "root",
    hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
  };

  assert.throws(
    () =>
      createSshProfileRegistry({
        defaultProfile: "athena",
        profiles: [profile, profile],
      }),
    /duplicate SSH profile: athena/,
  );
});

test("a malformed configuration file is rejected", () => {
  const path = configFile(`
defaultProfile: athena
profiles:
  - name: athena
    host: athena.example
    user: root
    hostKeyFingerprint: not-a-fingerprint
`);

  assert.throws(() => loadSshConfig(path), /invalid SSH configuration/);
});

test("a configuration file with an unknown field is rejected", () => {
  const path = configFile(`${validConfig}
unexpected: true
`);

  assert.throws(() => loadSshConfig(path), /invalid SSH configuration/);
});
