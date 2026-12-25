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
import { afterEach, expect, it } from "vitest";
import { modelRoutes, RESOURCE_STATE_KEY } from "../../runtime/model.ts";
import { interpreterArgv } from "../ssh/runner.ts";
import type { SshExecArgs } from "../ssh/service.ts";
import { podmanSecret, type PodmanSecretSpec } from "./secret.ts";

const secret = "db-password";
const secretId = "5891e8d621e15aef29efca12b";
const cid = "a".repeat(64);
const pid = "b".repeat(64);
const privateValue = "fixture-plaintext-do-not-log";
const routes = modelRoutes(podmanSecret).object;
const spec: PodmanSecretSpec = { ssh: "athena", secretRef: secret };
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

// Exercise the staged script, with CLI responses as fixtures. Keep raw data
// and the simulated secret store in the temp directory, as on the real host.
const cli = `#!/usr/bin/env python3
import json
import os
from pathlib import Path
import sys

fixture = json.loads(Path('fixture.json').read_text())
args = sys.argv[1:]
stage = 'unit paths' if Path(sys.argv[0]).name == 'systemd-analyze' else ' '.join(args[:2])
Path('calls').open('a').write(stage + '\\n')
if stage == fixture.get('fail'):
    print('${privateValue}', file=sys.stderr)
    sys.exit(125)
if stage == 'unit paths':
    print(Path('systemd').absolute())
elif stage == 'secret exists':
    sys.exit(0 if Path('present').exists() else 1)
elif stage == 'secret inspect':
    print(json.dumps([{'ID': '${secretId}', 'Spec': {'Name': '${secret}'}}]))
elif stage == 'container ps' and '--all' in args:
    print(*fixture['containerIds'], sep='\\n')
elif stage == 'pod ps':
    print(*[pod['Id'] for pod in fixture['pods']], sep='\\n')
elif stage == 'container inspect':
    print(json.dumps(fixture['containers']))
elif stage == 'pod inspect':
    print(json.dumps(fixture['pods']))
elif args == ['secret', 'rm', '--ignore', '--', '${secretId}']:
    if not fixture.get('sticky'):
        Path('present').unlink()
else:
    sys.exit(125)
`;

async function fixture(
  options: {
    absent?: boolean;
    sticky?: boolean;
    fail?: string;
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
      sticky: options.sticky,
    }),
  );
  await writeFile(join(directory, "calls"), "");
  if (!options.absent) await writeFile(join(directory, "present"), "");
  await writeFile(join(directory, "podman"), cli, { mode: 0o755 });
  await symlink("podman", join(directory, "systemd-analyze"));
  for (const [file, content] of Object.entries(options.files ?? {})) {
    const path = join(directory, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  const snapshot = { desired: { spec } };
  const state = new Map([[RESOURCE_STATE_KEY, snapshot]]);
  const ctx = {
    key: secret,
    get: async (name: string) => state.get(name) ?? null,
    clear: (name: string) => state.delete(name),
    objectClient: () => ({
      exec: async (input: SshExecArgs) => {
        if (Array.isArray(input.command))
          throw new Error("expected a staged script");
        const path = join(directory, "guard.py");
        await writeFile(path, input.command.script);
        const shell = input.shell?.shell as Parameters<
          typeof interpreterArgv
        >[0];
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
          },
        );
        if (result.error) throw result.error;
        if (
          result.stdout.includes(privateValue) ||
          result.stderr.includes(privateValue)
        ) {
          throw new Error("destroy leaked private inspect data");
        }
        return {
          exitCode: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
        };
      },
    }),
  } as unknown as ObjectContext;
  return {
    ctx,
    snapshot,
    destroy: (overrides = {}) =>
      routes.destroy(ctx, { spec: { ...spec, ...overrides } }),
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
  expect(await host.calls()).toEqual(["secret exists"]);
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
  expect((await host.calls()).slice(-2)).toEqual([
    "secret rm",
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
