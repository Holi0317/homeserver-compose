import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
  createSshProfileRegistry,
  loadSshConfig,
  loadSshProfileRegistry,
} from "./profiles.ts";

const validConfig = `
defaultProfile: athena
profiles:
  - name: athena
    host: athena.example
    port: 22
    user: root
    hostKeyFingerprint: SHA256:${"A".repeat(43)}
`;

it("the shipped configuration names a default profile", ({ expect }) => {
  const config = loadSshConfig();
  const registry = loadSshProfileRegistry();

  expect(config.defaultProfile).toBe("athena");
  expect(registry.defaultName()).toBe("athena");
  expect(registry.names()).toContain("athena");
});

it("a profile resolves to its connection details", ({ expect }) => {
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

  expect(registry.resolve()).toEqual({
    host: "athena.example",
    port: 2222,
    user: "root",
    hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
    connectTimeoutSec: 30,
    sudo: false,
  });
  expect(registry.resolve("athena")).toEqual(registry.resolve());
});

it("a profile carries its privilege", ({ expect }) => {
  const registry = createSshProfileRegistry({
    defaultProfile: "athena",
    profiles: [
      {
        name: "athena",
        host: "athena.example",
        port: 22,
        user: "root",
        hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
        sudo: true,
      },
    ],
  });

  expect(registry.resolve().sudo).toBe(true);
});

it("a profile without a privilege flag is unprivileged", ({ expect }) => {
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

  expect(registry.resolve().sudo).toBe(false);
});

it("the athena profile is privileged", ({ expect }) => {
  const registry = loadSshProfileRegistry();

  expect(registry.resolve("athena").sudo).toBe(true);
});

it("a profile may shorten the connection window", ({ expect }) => {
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

  expect(registry.resolve().connectTimeoutSec).toBe(5);
});

it("an unknown profile names the configured profiles", ({ expect }) => {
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

  expect(() => registry.resolve("uranus")).toThrow(
    /unknown SSH profile 'uranus'/,
  );
  expect(() => registry.resolve("uranus")).toThrow(/athena/);
});

it("a configuration without the default profile is rejected", ({ expect }) => {
  expect(() =>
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
  ).toThrow(/default SSH profile 'missing' is not configured/);
});

it("a duplicated profile name is rejected", ({ expect }) => {
  const profile = {
    name: "athena",
    host: "athena.example",
    port: 22,
    user: "root",
    hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
  };

  expect(() =>
    createSshProfileRegistry({
      defaultProfile: "athena",
      profiles: [profile, profile],
    }),
  ).toThrow(/duplicate SSH profile: athena/);
});

describe("configuration files", () => {
  let directory: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "ssh-config-"));
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  /** Write a configuration file in the test's temporary directory. */
  function configFile(content: string): string {
    const path = join(directory, "ssh.yaml");
    writeFileSync(path, content, "utf8");
    return path;
  }

  it("a malformed configuration file is rejected", ({ expect }) => {
    const path = configFile(`
defaultProfile: athena
profiles:
  - name: athena
    host: athena.example
    user: root
    hostKeyFingerprint: not-a-fingerprint
`);

    expect(() => loadSshConfig(path)).toThrow(/invalid SSH configuration/);
  });

  it("a configuration file with an unknown field is rejected", ({ expect }) => {
    const path = configFile(`${validConfig}
unexpected: true
`);

    expect(() => loadSshConfig(path)).toThrow(/invalid SSH configuration/);
  });
});
