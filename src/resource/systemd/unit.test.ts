import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readlink,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect as assert, it } from "vitest";
import type * as restate from "@restatedev/restate-sdk";
import { modelRoutes } from "../../runtime/model.ts";
import { file, FileSpecSchema } from "../file/service.ts";
import type { SshExecArgs } from "../ssh/service.ts";
import {
  serviceUnitFor,
  systemdUnit,
  unitFilePath,
  type SystemdUnitSpec,
} from "./unit.ts";

const linkScript = readFileSync(
  new URL("./unit-links.py", import.meta.url),
  "utf8",
);
const networkScript = readFileSync(
  new URL("./quadlet-network.py", import.meta.url),
  "utf8",
);
const fileScript = readFileSync(
  new URL("../file/file-operation.py", import.meta.url),
  "utf8",
);

const UNIT_CONTENT = "[Install]\nWantedBy=multi-user.target\n";
const ownedSpec: SystemdUnitSpec = {
  content: UNIT_CONTENT,
  enabled: true,
  state: "running",
  preventDestroy: false,
};
const networkSpec: SystemdUnitSpec = {
  ...ownedSpec,
  content: `[Network]\nDriver=bridge\n${UNIT_CONTENT}`,
};
const networkProof = {
  name: "systemd-ingress",
  id: "a".repeat(64),
  created: "2026-01-01T00:00:00.000000001Z",
  marker: "b".repeat(64),
};

function fakeContext(
  options: {
    key?: string;
    existing?: boolean;
    externalFragment?: string;
    fileError?: boolean;
  } = {},
) {
  const key = options.key ?? "httpbin.container";
  const service = serviceUnitFor(key);
  const fragment =
    options.externalFragment ??
    (key.endsWith(".service")
      ? unitFilePath(key)
      : `/run/systemd/generator/${service}`);
  const linkPath = `/etc/systemd/system/multi-user.target.wants/${service}`;
  const events: string[] = [];
  const state = new Map<string, unknown>();
  const host = {
    file: options.existing ? "1:2:1" : (null as string | null),
    loaded: options.existing === true || options.externalFragment !== undefined,
    active: false,
    matches: options.existing === true,
    links: [] as Array<{ path: string; target: string; identity: string }>,
    fail: "",
    network: null as typeof networkProof | null,
    networkBlocker: "",
    failNetworkVerification: false,
  };
  let version = 1;
  const ctx = {
    key,
    date: { now: async () => Date.UTC(2026, 0, 1) },
    run: (_name: string, fn: () => unknown) => fn(),
    get: async (name: string) => state.get(name) ?? null,
    set: (name: string, value: unknown) => state.set(name, value),
    clear: (name: string) => state.delete(name),
    objectClient(model: unknown, path: string) {
      if (model === file) {
        if (path !== unitFilePath(key)) throw new Error("wrong source path");
        return {
          apply: async (input: {
            spec: unknown;
            expectedIdentity?: string;
          }) => {
            const spec = FileSpecSchema.parse(input.spec);
            events.push("upload");
            if (
              input.expectedIdentity !== undefined &&
              input.expectedIdentity !== host.file
            )
              throw new Error("source incarnation changed before writing");
            if (options.fileError) {
              throw new Error(
                `upload failed for ${"content" in spec ? spec.content : spec.sourcePath}`,
              );
            }
            const created = host.file === null;
            const changed = created || !host.matches;
            if (changed) host.file = `1:2:${++version}`;
            host.matches = true;
            return { changed, created, identity: host.file, digest: "digest" };
          },
          refresh: async () => ({
            converged: host.file !== null && host.matches,
            observed: {
              identity: host.file,
              digest: host.file === null ? null : "digest",
            },
          }),
        };
      }
      return {
        exec: async ({ run, env }: SshExecArgs) => {
          let action: string;
          if (run.argv !== undefined) {
            const { argv } = run;
            action = argv[0] === "systemctl" ? argv[1] : argv[0];
          } else {
            assert(run.shell).toBe("python");
            if (!env) throw new Error("missing SSH script environment");
            switch (run.script) {
              case linkScript:
                assert(env).toMatchObject({
                  UNIT: service,
                  FRAGMENT: fragment,
                });
                action = env.LINKS ? "disable-links" : "scan-links";
                break;
              case networkScript:
                assert(env.ACTION).toMatch(/^network-/);
                assert(JSON.parse(env.NETWORK_REQUEST)).toMatchObject({
                  source: unitFilePath(key),
                  service,
                  fragment,
                });
                action = env.ACTION;
                break;
              case fileScript:
                assert(env).toMatchObject({ FILE_PATH: unitFilePath(key) });
                assert(env.ACTION).toMatch(/^(identify|remove)$/);
                action = env.ACTION;
                break;
              default:
                throw new Error("unexpected SSH script");
            }
          }
          events.push(action);
          if (host.fail === action) throw new Error(`remote ${action} failed`);
          let stdout = "";
          let exitCode = 0;
          switch (action) {
            case "daemon-reload":
              host.loaded =
                host.file !== null || options.externalFragment !== undefined;
              break;
            case "show":
              if (host.loaded) {
                stdout = `Id=${service}\nLoadState=loaded\nActiveState=${host.active ? "active" : "inactive"}\nFragmentPath=${fragment}\nUnitFileState=${host.links.length ? "enabled" : "disabled"}\n`;
              } else {
                stdout =
                  "LoadState=not-found\nActiveState=inactive\nFragmentPath=\n";
                exitCode = 1;
              }
              break;
            case "start":
              host.active = true;
              break;
            case "stop":
              host.active = false;
              break;
            case "ln":
            case "enable":
              host.links.push({
                path: linkPath,
                target: fragment,
                identity: `1:3:${++version}`,
              });
              break;
            case "scan-links":
              stdout = JSON.stringify({ links: host.links });
              break;
            case "disable-links": {
              const allowed = JSON.parse(
                env?.LINKS ?? "[]",
              ) as typeof host.links;
              if (
                host.links.some(
                  (link) =>
                    !allowed.some(
                      (item) =>
                        item.identity === link.identity &&
                        item.path === link.path &&
                        item.target === link.target,
                    ),
                )
              ) {
                stdout = JSON.stringify({
                  blocked: "unit has an unowned or changed enablement link",
                });
              } else {
                host.links = [];
                stdout = JSON.stringify({ links: [] });
              }
              break;
            }
            case "network-prepare":
              if (host.network === null) {
                host.network = { ...networkProof };
                stdout = JSON.stringify({ proof: host.network });
              } else {
                stdout = JSON.stringify({
                  blocked: "external Podman network already exists",
                });
              }
              break;
            case "network-check":
              stdout = JSON.stringify({ ok: true });
              break;
            case "network-inspect":
              stdout = JSON.stringify({ proof: host.network });
              break;
            case "network-retire":
              if (host.networkBlocker) {
                stdout = JSON.stringify({ blocked: host.networkBlocker });
              } else {
                const outcome = host.network ? "removed" : "alreadyAbsent";
                host.network = null;
                host.active = false;
                stdout = JSON.stringify({ outcome });
              }
              break;
            case "network-absent":
              stdout = JSON.stringify(
                host.failNetworkVerification
                  ? { error: "cannot verify Podman network ID absence" }
                  : { ok: true },
              );
              break;
            case "identify":
              stdout = JSON.stringify({
                file: host.file && { identity: host.file },
              });
              break;
            case "remove":
              if (host.file === null) {
                stdout = JSON.stringify({ outcome: "alreadyAbsent" });
              } else if (host.file === env?.IDENTITY) {
                host.file = null;
                stdout = JSON.stringify({ outcome: "removed" });
              } else {
                stdout = JSON.stringify({
                  outcome: "blocked",
                  reason: "file incarnation changed",
                });
              }
              break;
          }
          return { host: "athena.example", stdout, stderr: "", exitCode };
        },
      };
    },
  } as unknown as restate.ObjectContext;
  return { ctx, host, events };
}

const routes = modelRoutes(systemdUnit).object;
const owner = "ExampleWorkflow";

async function claimUnit(ctx: restate.ObjectContext, spec = ownedSpec) {
  const { claim, converged } = await routes.applyManaged(ctx, {
    owner,
    expectedVersion: null,
    input: { spec },
  });
  const { target, version } = claim;
  return { claim, converged, request: { owner, target, version } };
}

it("unit names resolve to their real system source paths", ({ expect }) => {
  expect(unitFilePath("httpbin.container")).toBe(
    "/etc/containers/systemd/httpbin.container",
  );
  expect(unitFilePath("tailscale-serve.service")).toBe(
    "/etc/systemd/system/tailscale-serve.service",
  );
  expect(unitFilePath("/srv/example.container")).toBe("/srv/example.container");
  expect(serviceUnitFor("httpbin.container")).toBe("httpbin.service");
  expect(serviceUnitFor("srv-persistent.mount")).toBe("srv-persistent.mount");
  expect(serviceUnitFor("podman-image-prune.timer")).toBe(
    "podman-image-prune.timer",
  );
  expect(serviceUnitFor("bare-name")).toBe("bare-name.service");
});

it("quadlet apply converges enablement and running state without content drift", async ({
  expect,
}) => {
  const { ctx, host, events } = fakeContext({ existing: true });
  const result = await routes.apply(ctx, { spec: ownedSpec });
  expect(result).toMatchObject({ changed: false, action: null });
  expect(host).toMatchObject({ active: true, file: "1:2:1" });
  expect(host.links).toEqual([
    expect.objectContaining({
      target: "/run/systemd/generator/httpbin.service",
    }),
  ]);
  expect(events.indexOf("daemon-reload")).toBeLessThan(events.indexOf("ln"));
  expect(events.indexOf("ln")).toBeLessThan(events.indexOf("start"));
});

it("unit refresh includes declared enablement and active state", async ({
  expect,
}) => {
  const { ctx, host } = fakeContext();
  await routes.apply(ctx, { spec: ownedSpec });
  await expect(routes.refresh(ctx, { spec: ownedSpec })).resolves.toMatchObject(
    { converged: true },
  );
  host.links = [];
  host.active = false;
  await expect(routes.refresh(ctx, { spec: ownedSpec })).resolves.toMatchObject(
    { converged: false },
  );
});

it("unit snapshots redact content and sanitize nested apply failures", async ({
  expect,
}) => {
  const content = "[Service]\nEnvironment=SECRET=do-not-persist\n";
  const { ctx } = fakeContext({ fileError: true });
  await expect(routes.apply(ctx, { spec: { content } })).rejects.toThrow(
    /do-not-persist/,
  );
  const snapshot = await routes.status(ctx);
  expect(snapshot?.desired.spec).not.toHaveProperty("content");
  expect(snapshot?.desired.spec).toHaveProperty(
    "contentDigest",
    expect.stringMatching(/^[a-f0-9]{64}$/),
  );
  expect(snapshot?.observation).toBeNull();
  expect(snapshot?.lastApply).toMatchObject({
    status: "failed",
    error: expect.stringMatching(/\[redacted\]/),
  });
  expect(JSON.stringify(snapshot)).not.toMatch(/do-not-persist/);
});

it("forgets a process assertion without stopping the process or touching its OS unit", async ({
  expect,
}) => {
  const { ctx, host, events } = fakeContext({
    key: "systemd-journald.service",
    externalFragment: "/usr/lib/systemd/system/systemd-journald.service",
  });
  const spec = { state: "running" } as const;
  await expect(
    routes.destroy(ctx, { spec: { ...spec, preventDestroy: false } }),
  ).rejects.toThrow(/process-only/);
  const { claim, request } = await claimUnit(ctx, spec);
  expect(claim).toMatchObject({ binding: "external", protected: false });
  const before = [...events];
  await expect(routes.destroyManaged(ctx, request)).resolves.toMatchObject({
    outcome: "blocked",
  });
  await expect(routes.forgetManaged(ctx, request)).resolves.toMatchObject({
    outcome: "forgotten",
  });
  expect(events).toEqual(before);
  expect(host.active).toBe(true);
});

it.for(["httpbin.container", "storage.service"])(
  "retires %s only after stop and exact link disable",
  async (key, { expect }) => {
    const { ctx, host, events } = fakeContext({ key });
    const { converged, claim, request } = await claimUnit(ctx);
    expect(converged).toBe(true);
    expect(claim.binding).toBe("owned");
    events.length = 0;
    await expect(routes.destroyManaged(ctx, request)).resolves.toMatchObject({
      outcome: "removed",
    });
    expect(events).toEqual([
      "identify",
      "show",
      "scan-links",
      "stop",
      "show",
      "disable-links",
      "remove",
      "daemon-reload",
      "show",
      "identify",
      "scan-links",
    ]);
    expect(host).toMatchObject({
      file: null,
      active: false,
      loaded: false,
      links: [],
    });
    expect(await routes.ownershipStatus(ctx)).toBeNull();
  },
);

it.for(["stop", "disable-links"])(
  "does not unlink the source or lose its claim when %s fails",
  async (step, { expect }) => {
    const { ctx, host, events } = fakeContext();
    const { claim, request } = await claimUnit(ctx);
    host.fail = step;
    events.length = 0;
    await expect(routes.destroyManaged(ctx, request)).rejects.toThrow(
      `remote ${step} failed`,
    );
    expect(events).not.toContain("remove");
    expect(host.file).not.toBeNull();
    expect(await routes.ownershipStatus(ctx)).toEqual(claim);
    host.fail = "";
    await expect(routes.destroyManaged(ctx, request)).resolves.toMatchObject({
      outcome: "removed",
    });
  },
);

it("preserves a pre-existing source and refuses changed source and link identities", async ({
  expect,
}) => {
  const existing = fakeContext({ existing: true });
  const unowned = await claimUnit(existing.ctx);
  expect(unowned.claim.binding).toBe("unknown");
  await expect(
    routes.destroyManaged(existing.ctx, unowned.request),
  ).resolves.toMatchObject({ outcome: "blocked" });

  const { ctx, host, events } = fakeContext();
  const { request } = await claimUnit(ctx);
  const source = host.file;
  host.file = "1:9:9";
  events.length = 0;
  await expect(routes.destroyManaged(ctx, request)).resolves.toMatchObject({
    outcome: "blocked",
    reason: expect.stringMatching(/source incarnation/),
  });
  await expect(
    routes.applyManaged(ctx, {
      owner,
      expectedVersion: request.version,
      input: { spec: ownedSpec },
    }),
  ).rejects.toThrow(/source incarnation/);
  host.file = source;
  host.links[0].identity = "1:8:8";
  await expect(routes.destroyManaged(ctx, request)).resolves.toMatchObject({
    outcome: "blocked",
    reason: expect.stringMatching(/enablement link/),
  });
  expect(events).not.toContain("stop");
  expect(events).not.toContain("remove");
});

it("retains default source protection on later apply", async ({ expect }) => {
  const { ctx } = fakeContext();
  const { preventDestroy: _prevent, ...defaultSpec } = ownedSpec;
  const initial = await claimUnit(ctx, defaultSpec);
  expect(initial.claim.protected).toBe(true);
  const { claim } = await routes.applyManaged(ctx, {
    owner,
    expectedVersion: initial.claim.version,
    input: { spec: ownedSpec },
  });
  expect(claim.protected).toBe(true);
  await expect(
    routes.destroyManaged(ctx, { ...initial.request, version: claim.version }),
  ).resolves.toMatchObject({
    outcome: "blocked",
    reason: expect.stringMatching(/protected/),
  });
});

it("does not adopt a pre-existing runtime network and keeps standalone apply unchanged", async ({
  expect,
}) => {
  const standalone = fakeContext({ key: "ingress.network" });
  await routes.apply(standalone.ctx, { spec: networkSpec });
  expect(
    standalone.events.filter((event) => event.startsWith("network-")),
  ).toEqual([]);
  await expect(
    routes.destroy(standalone.ctx, { spec: networkSpec }),
  ).rejects.toThrow(/requires an owned runtime binding/);

  const { ctx, host, events } = fakeContext({ key: "ingress.network" });
  host.network = { ...networkProof, marker: "c".repeat(64) };
  await expect(claimUnit(ctx, networkSpec)).rejects.toThrow(
    /external Podman network/,
  );
  expect(host.network.marker).toBe("c".repeat(64));
  expect(events).not.toContain("start");
  expect(events).not.toContain("ln");
  expect(await routes.ownershipStatus(ctx)).toMatchObject({
    binding: "unknown",
    phase: "provisional",
  });
});

it("retains the claim and every artifact on a network consumer refusal", async ({
  expect,
}) => {
  const { ctx, host, events } = fakeContext({ key: "ingress.network" });
  const { claim, request } = await claimUnit(ctx, networkSpec);
  expect(claim.binding).toBe("owned");
  host.networkBlocker = "network is in use by Podman container stopped-client";
  const artifacts = { ...host };
  events.length = 0;
  await expect(routes.destroyManaged(ctx, request)).resolves.toMatchObject({
    outcome: "blocked",
    reason: /stopped-client/,
  });
  expect(host).toEqual(artifacts);
  expect(events).toEqual(["identify", "show", "scan-links", "network-retire"]);
  expect(await routes.ownershipStatus(ctx)).toEqual(claim);
});

it("keeps network retirement pending when final verification fails", async ({
  expect,
}) => {
  const { ctx, host, events } = fakeContext({ key: "ingress.network" });
  const { claim, request } = await claimUnit(ctx, networkSpec);
  host.failNetworkVerification = true;
  events.length = 0;
  await expect(routes.destroyManaged(ctx, request)).rejects.toThrow(
    /network ID absence/,
  );
  expect(host).toMatchObject({
    network: null,
    active: false,
    file: null,
    loaded: false,
    links: [],
  });
  expect(events).not.toContain("stop");
  expect(events).not.toContain("disable");
  expect(await routes.ownershipStatus(ctx)).toEqual(claim);
  expect(await routes.status(ctx)).not.toBeNull();
  host.failNetworkVerification = false;
  await expect(routes.destroyManaged(ctx, request)).resolves.toMatchObject({
    outcome: "alreadyAbsent",
  });
  expect(await routes.ownershipStatus(ctx)).toBeNull();
});

it("checks Quadlet network retirement against local Podman and systemd command fixtures", ({
  expect,
}) => {
  const script = fileURLToPath(
    new URL("./quadlet-network.test.py", import.meta.url),
  );
  const result = spawnSync("python3", [script], { encoding: "utf8" });
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
});

it("refuses an alias key or a different loaded fragment before writing", async ({
  expect,
}) => {
  const alias = fakeContext({
    key: "/etc/containers/systemd/httpbin.container",
  });
  await expect(routes.apply(alias.ctx, { spec: ownedSpec })).rejects.toThrow(
    /canonical address/,
  );
  expect(alias.events).toEqual([]);
  const collision = fakeContext({
    externalFragment: "/etc/systemd/system/httpbin.service",
  });
  await expect(
    routes.apply(collision.ctx, { spec: ownedSpec }),
  ).rejects.toThrow(/different unit fragment/);
  expect(collision.events).toEqual(["show"]);
});

it("the link helper removes exact owned links but refuses foreign or replaced links", async ({
  expect,
}) => {
  const temp = await mkdtemp(join(tmpdir(), "unit-links-"));
  const root = await realpath(temp);
  const wants = join(root, "multi-user.target.wants");
  const path = join(wants, "example.service");
  const fragment = "/run/systemd/generator/example.service";
  const foreign = join(root, "other.service");
  const script = fileURLToPath(new URL("./unit-links.py", import.meta.url));
  const run = (links?: unknown) => {
    const result = spawnSync(
      "python3",
      [
        "-c",
        "import json,runpy,sys; print(json.dumps(runpy.run_path(sys.argv[1])['operate']((sys.argv[2],))))",
        script,
        root,
      ],
      {
        env: {
          ...process.env,
          UNIT: "example.service",
          FRAGMENT: fragment,
          ...(links !== undefined && { LINKS: JSON.stringify(links) }),
        },
        encoding: "utf8",
      },
    );
    if (result.status !== 0)
      throw new Error(result.stderr, { cause: result.error });
    return JSON.parse(result.stdout);
  };
  try {
    await mkdir(wants);
    await symlink(fragment, path);
    await symlink("/usr/lib/systemd/system/other.service", foreign);
    const initial = run().links;
    expect(initial).toEqual([
      expect.objectContaining({ path, target: fragment }),
    ]);
    expect(run([])).toMatchObject({
      blocked: expect.stringMatching(/unowned/),
    });
    await rm(path);
    await symlink("/usr/lib/systemd/system/example.service", path);
    expect(run(initial)).toMatchObject({
      blocked: expect.stringMatching(/changed/),
    });
    expect(await readlink(path)).toBe(
      "/usr/lib/systemd/system/example.service",
    );
    await rm(path);
    await symlink(fragment, path);
    expect(run(run().links)).toEqual({ links: [] });
    await expect(readlink(path)).rejects.toThrow(/ENOENT/);
    expect(await readlink(foreign)).toBe(
      "/usr/lib/systemd/system/other.service",
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
