import { spawnSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ObjectContext } from "@restatedev/restate-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { modelRoutes, RESOURCE_STATE_KEY } from "../../runtime/model.ts";
import { secretStore } from "../../secrets/store.ts";
import { sshProfileRegistry } from "../ssh/profiles.ts";
import { interpreterArgv } from "../ssh/runner.ts";
import type { SshExecArgs, SshPipeArgs } from "../ssh/service.ts";
import { podmanSecret, type PodmanSecretSpec } from "./secret.ts";

const secret = "db-password";
const secretId = "a".repeat(25);
const successorId = "b".repeat(25);
const cid = "a".repeat(64);
const pid = "b".repeat(64);
const privateValue = "fixture-plaintext-do-not-log";
const routes = modelRoutes(podmanSecret).object;
const spec: PodmanSecretSpec = { ssh: "athena", secretRef: secret };
const owner = "TestWorkflow";
const fingerprint = sshProfileRegistry.resolve("athena").hostKeyFingerprint;
const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

// Exercise the staged script, with CLI responses as fixtures. Keep raw data
// and the simulated secret store in the temp directory, as on the real host.
const cli = `#!/usr/bin/env python3
import json
from pathlib import Path
import sys

fixture = json.loads(Path('fixture.json').read_text())
args = sys.argv[1:]
systemd = Path(sys.argv[0]).name == 'systemd-analyze'
if not systemd:
    assert args.pop(0) == '--remote=false'
stage = 'unit paths' if systemd else ' '.join(args[:2])
if args[:2] == ['secret', 'create']:
    stage += ' --replace' if '--replace' in args else ''
if args and args[0] == 'info':
    stage = 'store'
Path('calls').open('a').write(stage + '\\n')
present = Path('present')
identity = present.read_text() if present.exists() else None
if stage == fixture.get('fail') or (
    stage == 'secret exists' and fixture.get('failVerify') and Path('removed').exists()
):
    print('${privateValue}', file=sys.stderr)
    sys.exit(125)
if stage == 'unit paths':
    print(Path('systemd').absolute())
elif stage == 'store':
    print(Path(Path('store').read_text()).absolute())
elif stage == 'secret exists':
    sys.exit(0 if identity is not None and args[-1] in ('${secret}', identity) else 1)
elif stage == 'secret inspect' and identity is not None and args[-1] in ('${secret}', identity):
    print(json.dumps([{'ID': identity, 'Spec': {'Name': '${secret}', 'Hidden': '${privateValue}'}}]))
elif args[:2] == ['secret', 'create']:
    assert args[-3:] == ['--', '${secret}', '-']
    assert (identity is not None) == ('--replace' in args)
    assert sys.stdin.read() == '${privateValue}'
    new_id = '${successorId}' if identity == '${secretId}' else '${secretId}'
    present.write_text(new_id)
    print(new_id)
elif stage == 'container ps' and '--all' in args:
    print(*fixture['containerIds'], sep='\\n')
elif stage == 'pod ps':
    print(*[pod['Id'] for pod in fixture['pods']], sep='\\n')
elif stage == 'container inspect':
    print(json.dumps(fixture['containers']))
elif stage == 'pod inspect':
    print(json.dumps(fixture['pods']))
elif args == ['secret', 'rm', '--ignore', '--', identity]:
    if not fixture.get('sticky'):
        present.unlink()
        Path('removed').touch()
else:
    sys.exit(125)
`;

async function fixture(
  options: {
    absent?: boolean;
    sticky?: boolean;
    fail?: string;
    failVerify?: boolean;
    containers?: ReadonlyArray<Record<string, unknown>>;
    containerIds?: readonly string[];
    pods?: ReadonlyArray<Record<string, unknown>>;
    files?: Record<string, string>;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "podman-destroy-"));
  directories.push(directory);
  const containers = options.containers ?? [];
  await writeFile(
    join(directory, "fixture.json"),
    JSON.stringify({
      containers,
      containerIds: options.containerIds ?? containers.map((row) => row.Id),
      pods: options.pods ?? [],
      fail: options.fail,
      failVerify: options.failVerify,
      sticky: options.sticky,
    }),
  );
  await writeFile(join(directory, "calls"), "");
  await writeFile(join(directory, "store"), "store-a");
  if (!options.absent) await writeFile(join(directory, "present"), secretId);
  await writeFile(join(directory, "podman"), cli, { mode: 0o755 });
  await symlink("podman", join(directory, "systemd-analyze"));
  for (const [file, content] of Object.entries(options.files ?? {})) {
    const path = join(directory, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  const snapshot = { desired: { spec } };
  const state = new Map<string, unknown>([[RESOURCE_STATE_KEY, snapshot]]);
  const runScript = async (input: SshExecArgs, stdin?: string) => {
    expect(input.expectedHostKeyFingerprint).toBe(fingerprint);
    if (Array.isArray(input.command))
      throw new Error("expected a staged script");
    const path = join(directory, "guard.py");
    await writeFile(path, input.command.script);
    const shell = input.shell?.shell as Parameters<typeof interpreterArgv>[0];
    const [program, ...args] = interpreterArgv(shell);
    const result = spawnSync(
      program,
      args.map((word) => (word === "{0}" ? path : word)),
      {
        cwd: directory,
        env: {
          ...process.env,
          ...input.shell?.env,
          PATH: `${directory}:${process.env.PATH}`,
          QUADLET_UNIT_DIRS: join(directory, "quadlet"),
        },
        encoding: "utf8",
        input: stdin,
      },
    );
    if (result.error) throw result.error;
    expect(result.stdout).not.toContain(privateValue);
    expect(result.stderr).not.toContain(privateValue);
    return {
      exitCode: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
  const ctx = {
    key: secret,
    date: { now: async () => 0 },
    run: (nameOrFn: string | (() => unknown), fn: () => unknown) =>
      typeof nameOrFn === "function" ? nameOrFn() : fn(),
    get: async (name: string) => state.get(name) ?? null,
    set: (name: string, value: unknown) => state.set(name, value),
    clear: (name: string) => state.delete(name),
    objectClient: () => ({
      exec: runScript,
      pipeExec: async (input: SshPipeArgs) => {
        expect(input.localPrefix).toEqual({
          secretRef: secret,
          stripNewlines: true,
        });
        return runScript(input, privateValue);
      },
    }),
  } as unknown as ObjectContext;
  return {
    ctx,
    snapshot,
    destroy: (overrides = {}) =>
      routes.destroy(ctx, { spec: { ...spec, ...overrides } }),
    applyManaged: (expectedVersion: number | null = null, overrides = {}) => {
      vi.spyOn(secretStore, "verify").mockResolvedValue(undefined);
      return routes.applyManaged(ctx, {
        owner,
        expectedVersion,
        input: { spec: { ...spec, ...overrides } },
      });
    },
    replace: () => writeFile(join(directory, "present"), successorId),
    remove: () => rm(join(directory, "present")),
    changeStore: () => writeFile(join(directory, "store"), "store-b"),
    calls: async () =>
      (await readFile(join(directory, "calls"), "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean),
  };
}

it("explicit protection prevents even probing the host", async ({ expect }) => {
  const host = await fixture();
  await expect(host.destroy({ preventDestroy: true })).rejects.toThrow(
    /destroy prevented/,
  );
  expect(await host.calls()).toEqual([]);
  expect(await routes.status(host.ctx)).toEqual(host.snapshot);
});

it("clears the snapshot for an already absent secret without trying removal", async ({
  expect,
}) => {
  const host = await fixture({ absent: true });
  await expect(host.destroy()).resolves.toEqual({ destroyed: true });
  expect(await host.calls()).not.toContain("secret rm");
  expect(await routes.status(host.ctx)).toBeNull();
});

it("removes by ID and verifies absence, without matching a longer secret name", async ({
  expect,
}) => {
  const host = await fixture({
    containers: [
      {
        Id: cid,
        Name: "other",
        Config: {
          CreateCommand: [
            "podman",
            "run",
            "--secret=db-password-old,type=env,target=OTHER",
            "app",
          ],
          Env: [`OTHER=*******`, `CREDENTIAL=${privateValue}`],
        },
      },
    ],
    files: {
      "quadlet/other.container":
        "[Container]\nSecret=db-password-old,type=mount\n",
    },
  });
  await expect(host.destroy({ preventDestroy: false })).resolves.toEqual({
    destroyed: true,
  });
  expect((await host.calls()).slice(-4)).toEqual([
    "secret rm",
    "store",
    "secret exists",
    "secret exists",
  ]);
  expect(await routes.status(host.ctx)).toBeNull();
});

it.each([
  [
    "running env container",
    {
      containers: [
        {
          Id: cid,
          Name: "running",
          State: { Status: "running" },
          Config: {
            CreateCommand: [
              "podman",
              "run",
              "--secret",
              `${secretId.slice(0, 12)},type=env,target=PASSWORD`,
              "app",
            ],
            Env: [`PASSWORD=${privateValue}`],
          },
        },
      ],
    },
    /in use by container running/,
  ],
  [
    "stopped mount container",
    {
      containers: [
        {
          Id: cid,
          Name: "stopped",
          State: { Status: "exited" },
          Config: {
            Secrets: [{ ID: "previous-id", Name: secret }],
          },
        },
      ],
    },
    /in use by container stopped/,
  ],
  [
    "pod member",
    {
      containers: [
        {
          Id: cid,
          Name: "member",
          Config: { Secrets: [{ ID: secretId, Name: secret }] },
        },
      ],
      pods: [{ Id: pid, Name: "consumer-pod", Containers: [{ Id: cid }] }],
    },
    /in use by container member \(pod consumer-pod\)/,
  ],
  [
    "inactive Quadlet",
    {
      files: {
        "quadlet/nested/app.container": `[Container]\nSecret=${secret},type=env\n`,
      },
    },
    /in use by unit .*app\.container/,
  ],
  [
    "Quadlet PodmanArgs drop-in",
    {
      files: {
        "quadlet/app.container.d/secret.conf": `[Container]\nPodmanArgs=--secret \\\n  '${secret},type=env'\n`,
      },
    },
    /in use by unit .*secret\.conf/,
  ],
  [
    "systemd service",
    {
      files: {
        "systemd/app.service": `[Service]\nExecStart=-/usr/bin/podman run "--secret=${secret},type=env" app\n`,
      },
    },
    /in use by unit .*app\.service/,
  ],
  [
    "unparseable systemd service",
    {
      files: {
        "systemd/app.service": `[Service]\nExecStart=podman run "--secret=${privateValue}\n`,
      },
    },
    /cannot inspect unit .*app\.service\nValueError traceback.*\n .* in check_units\n .* in check_unit/,
  ],
  [
    "dynamic systemd arguments",
    {
      files: {
        "systemd/app.service":
          "[Service]\nExecStart=podman run $CONTAINER_ARGS app\n",
      },
    },
    /cannot resolve dynamic Podman arguments/,
  ],
  [
    "opaque Kubernetes definition",
    { files: { "quadlet/app.kube": "[Kube]\nYaml=app.yaml\n" } },
    /cannot verify a Kubernetes manifest/,
  ],
  ["incomplete inspect", { containerIds: [cid] }, /incomplete results/],
  [
    "opaque env metadata",
    {
      containers: [
        {
          Id: cid,
          Name: "opaque",
          Config: { Env: [`PASSWORD=${privateValue}`] },
        },
      ],
    },
    /cannot verify environment secret references/,
  ],
  [
    "Podman access failure",
    { fail: "container ps" },
    /list Podman containers failed \(exit 125\)/,
  ],
  [
    "systemd path discovery failure",
    { fail: "unit paths" },
    /list systemd unit paths failed \(exit 125\)/,
  ],
  [
    "existence probe failure",
    { fail: "secret exists" },
    /check secret existence failed \(exit 125\)/,
  ],
] as const)(
  "keeps the snapshot and blocks removal for %s",
  async (_, options, error) => {
    const host = await fixture(options);
    await expect(host.destroy()).rejects.toThrow(error);
    expect(await host.calls()).not.toContain("secret rm");
    expect(await routes.status(host.ctx)).toEqual(host.snapshot);
  },
);

it.each([
  [{ fail: "secret rm" }, /remove secret failed \(exit 125\)/],
  [{ sticky: true }, /secret still exists after removal/],
])(
  "keeps the snapshot when removal cannot be confirmed: %j",
  async (options, error) => {
    const host = await fixture(options);
    await expect(host.destroy()).rejects.toThrow(error);
    expect(await routes.status(host.ctx)).toEqual(host.snapshot);
  },
);

it.each([true, false])(
  "only binds a newly created secret (initially absent: %s)",
  async (absent) => {
    const host = await fixture({ absent });
    const { claim, result } = await host.applyManaged();
    expect(result.created).toBe(absent);
    expect(claim.binding).toBe(absent ? "owned" : "unknown");
    expect(await host.calls()).toContain(
      absent ? "secret create" : "secret create --replace",
    );
    const receipt = await routes.destroyManaged(host.ctx, {
      owner,
      target: claim.target,
      version: claim.version,
    });
    expect(receipt.outcome).toBe(absent ? "removed" : "blocked");
    expect((await host.calls()).includes("secret rm")).toBe(absent);
  },
);

it("moves the binding to the replacement ID on a subsequent managed apply", async () => {
  const host = await fixture({ absent: true });
  const first = await host.applyManaged();
  const { claim, result } = await host.applyManaged(first.claim.version);
  expect(result).toEqual({ secretId: successorId, created: false });
  await expect(
    routes.destroyManaged(host.ctx, {
      owner,
      target: claim.target,
      version: claim.version,
    }),
  ).resolves.toMatchObject({ outcome: "removed" });
});

it("preserves a managed protection when a later apply omits the flag", async () => {
  const host = await fixture({ absent: true });
  const first = await host.applyManaged(null, { preventDestroy: true });
  const { claim } = await host.applyManaged(first.claim.version);
  expect(claim).toMatchObject({ binding: "owned", protected: true });
  await expect(
    routes.destroyManaged(host.ctx, {
      owner,
      target: claim.target,
      version: claim.version,
    }),
  ).resolves.toMatchObject({
    outcome: "blocked",
    reason: expect.stringContaining("protected"),
  });
  expect(await host.calls()).not.toContain("secret rm");
});

it.each([
  ["secret incarnation changed", "replace"],
  ["secret store changed", "changeStore"],
] as const)("retains the claim when the %s", async (reason, change) => {
  const host = await fixture({ absent: true });
  const { claim } = await host.applyManaged();
  await host[change]();
  await expect(
    routes.destroyManaged(host.ctx, {
      owner,
      target: claim.target,
      version: claim.version,
    }),
  ).resolves.toMatchObject({
    outcome: "blocked",
    reason: expect.stringContaining(reason),
  });
  await expect(host.applyManaged(claim.version)).rejects.toThrow(
    change === "replace" ? /incarnation changed/ : /target does not match/,
  );
  expect(await host.calls()).not.toContain("secret rm");
  expect(await host.calls()).not.toContain("secret create --replace");
  expect(await routes.ownershipStatus(host.ctx)).toEqual(claim);
});

it("returns a blocked outcome for a live consumer without releasing the claim", async () => {
  const host = await fixture({
    absent: true,
    files: { "quadlet/app.container": `[Container]\nSecret=${secret}\n` },
  });
  const { claim } = await host.applyManaged();
  await expect(
    routes.destroyManaged(host.ctx, {
      owner,
      target: claim.target,
      version: claim.version,
    }),
  ).resolves.toMatchObject({
    outcome: "blocked",
    reason: expect.stringMatching(/in use by unit .*app\.container/),
  });
  expect(await host.calls()).not.toContain("secret rm");
  expect(await routes.ownershipStatus(host.ctx)).toEqual(claim);
});

it("retains ownership when removal happened but the absence probe failed", async () => {
  const host = await fixture({ absent: true, failVerify: true });
  const { claim } = await host.applyManaged();
  await expect(
    routes.destroyManaged(host.ctx, {
      owner,
      target: claim.target,
      version: claim.version,
    }),
  ).rejects.toThrow(/verify secret absence failed \(exit 125\)/);
  expect(await host.calls()).toContain("secret rm");
  expect(await routes.ownershipStatus(host.ctx)).toEqual(claim);
  expect(await routes.status(host.ctx)).not.toBeNull();
});

it("reports already absent only after checking the bound ID", async () => {
  const host = await fixture({ absent: true });
  const { claim } = await host.applyManaged();
  await host.remove();
  await expect(
    routes.destroyManaged(host.ctx, {
      owner,
      target: claim.target,
      version: claim.version,
    }),
  ).resolves.toMatchObject({ outcome: "alreadyAbsent" });
  expect((await host.calls()).slice(-2)).toEqual([
    "secret exists",
    "secret exists",
  ]);
  expect(await host.calls()).not.toContain("secret rm");
});
