import type * as restate from "@restatedev/restate-sdk";
import { it } from "vitest";
import { sha256 } from "../../checksum.ts";
import { modelRoutes } from "../../runtime/model.ts";
import { file } from "../file/service.ts";
import { systemdUnit } from "../systemd/unit.ts";
import { caddyIngress, INGRESS_KEY } from "./config.ts";
import { renderInventory } from "./render.ts";
import { InventorySchema } from "./schema.ts";

const directory = "/srv/persistent/caddy/config";
const active = `${directory}/caddy.json`;
const one = "913a64fe-bad1-4e5d-8c6a-510d10a3e4c0";
const two = "ae388a61-cab1-43c2-805b-9dab2d3e9694";
const alpha = {
  name: "alpha",
  public: {
    host: "alpha.example.com",
    upstreams: [{ name: "alpha", port: 8080 }],
  },
};
const beta = {
  name: "beta",
  public: {
    host: "beta.example.com",
    upstreams: [{ name: "beta", port: 8080 }],
  },
};
const routes = modelRoutes(caddyIngress).object;

function fakeContext(systemctlOutput?: string) {
  const state = new Map<string, unknown>();
  const files = new Map<string, { content: string; identity: string }>();
  const commands: Array<string[] | string> = [];
  let version = 1;
  let failReload = false;
  let running = false;
  const advertised = new Set<string>();
  const bindings = new Map<string, Map<string, string>>();
  const ctx = {
    key: INGRESS_KEY,
    rand: { uuidv4: () => one },
    get: async (key: string) => state.get(key) ?? null,
    set: (key: string, value: unknown) =>
      state.set(key, structuredClone(value)),
    clear: (key: string) => state.delete(key),
    run: async (_name: string, callback: () => unknown) => await callback(),
    objectClient(service: unknown, key: string) {
      if (service === file)
        return {
          apply: async ({ spec }: { spec: { content: string } }) => {
            const identity = `1:${version++}:1`;
            files.set(key, { content: spec.content, identity });
            return { identity };
          },
        };
      if (service === systemdUnit)
        return {
          apply: async () => ({
            artifacts: {
              source: "/etc/systemd/system/tailscale-serve.service",
              identity: "1:100:1",
              links: [],
            },
          }),
        };
      return {
        exec: async ({
          run,
          env,
        }: {
          run: { argv: string[] } | { script: string };
          env?: Record<string, string>;
        }) => {
          const args = "argv" in run ? run.argv : undefined;
          commands.push("script" in run ? run.script : run.argv);
          let stdout = "";
          if (env?.ACTION === "identify") {
            const artifact = files.get(env.FILE_PATH);
            stdout = JSON.stringify({
              file: artifact ? { identity: artifact.identity } : null,
            });
          } else if (env?.ACTION === "remove") {
            const found = files.get(env.FILE_PATH);
            if (found && found.identity !== env.IDENTITY)
              throw new Error("wrong identity");
            files.delete(env.FILE_PATH);
            stdout = JSON.stringify({
              outcome: found ? "removed" : "alreadyAbsent",
            });
          } else if (args === undefined) {
            throw new Error("Unexpected SSH script");
          } else if (args[0] === "sha256sum") {
            stdout = sha256(files.get(args.at(-1)!)!.content);
          } else if (args[0] === "cp" || args[0] === "mv") {
            const old = args.at(-2)!;
            const artifact = files.get(old)!;
            if (args[0] === "mv") files.delete(old);
            files.set(
              args.at(-1)!,
              args[0] === "mv"
                ? artifact
                : { ...artifact, identity: `1:${version++}:1` },
            );
          } else if (args[0] === "systemctl" && args[1] === "show") {
            stdout =
              systemctlOutput ??
              `LoadState=loaded\nActiveState=${running ? "active" : "inactive"}\n`;
          } else if (
            args[0] === "systemctl" &&
            args[1] === "reload" &&
            failReload
          ) {
            failReload = false;
            throw new Error("reload failed");
          } else if (args[0] === "tailscale") {
            const name = args.at(-1)!;
            if (args[1] === "debug") {
              stdout = JSON.stringify({ AdvertiseServices: [...advertised] });
            } else if (args[2] === "status") {
              stdout = JSON.stringify({
                Services: Object.fromEntries(
                  [...bindings].map(([service, ports]) => [
                    service,
                    {
                      TCP: Object.fromEntries(
                        [...ports].map(([port]) => [
                          port,
                          { [port === "443" ? "HTTPS" : "HTTP"]: true },
                        ]),
                      ),
                      Web: Object.fromEntries(
                        [...ports].map(([port, backend]) => [
                          `${service.slice(4)}.tailnet.ts.net:${port}`,
                          { Handlers: { "/": { Proxy: `http://${backend}` } } },
                        ]),
                      ),
                    },
                  ]),
                ),
              });
            } else if (args[2] === "drain") {
              advertised.delete(name);
            } else if (args[2] === "clear") {
              bindings.delete(name);
            } else if (args[2] === "advertise") {
              advertised.add(name);
            } else if (args[2].startsWith("--service=")) {
              const service = args[2].slice("--service=".length);
              const port = args[3].split("=")[1];
              const current = bindings.get(service) ?? new Map();
              current.set(port, name);
              bindings.set(service, current);
            }
          }
          return { stdout, stderr: "", exitCode: 0 };
        },
      };
    },
  } as unknown as restate.ObjectContext;
  return {
    ctx,
    files,
    commands,
    bindings,
    advertised,
    failNextReload: () => {
      failReload = true;
    },
    start: () => {
      running = true;
    },
  };
}

async function boot(host: ReturnType<typeof fakeContext>) {
  await routes.apply(host.ctx, { spec: { configDirectory: directory } });
  host.start();
  await routes.finish(host.ctx);
}

it.for([
  "LoadState=loaded&ActiveState=active\n",
  "LoadState=loaded\nActiveState=%61ctive\n",
  "LoadState=not-found\nLoadState=loaded\nActiveState=active\n",
])("rejects invalid systemctl states (%j)", async (stdout, { expect }) => {
  const { ctx } = fakeContext(stdout);
  await expect(
    routes.apply(ctx, { spec: { configDirectory: directory } }),
  ).rejects.toThrow(/Could not verify the state/);
});

it("does not seed app sites on a fresh deployment; removing one preserves the other", async ({
  expect,
}) => {
  const host = fakeContext();
  await boot(host);
  expect(host.files.get(active)?.content).not.toContain("httpbin");
  await routes.upsertSite(host.ctx, { site: alpha, incarnation: one });
  await routes.upsertSite(host.ctx, { site: beta, incarnation: two });
  expect(host.files.get(active)?.content).toContain("alpha.example.com");
  expect(host.files.get(active)?.content).toContain("beta.example.com");
  await expect(
    routes.removeSite(host.ctx, { name: "alpha", incarnation: two }),
  ).resolves.toMatchObject({ outcome: "blocked" });
  await expect(
    routes.removeSite(host.ctx, { name: "alpha", incarnation: one }),
  ).resolves.toEqual({ outcome: "removed" });
  await expect(
    routes.removeSite(host.ctx, { name: "alpha", incarnation: one }),
  ).resolves.toEqual({ outcome: "alreadyAbsent" });
  expect(host.files.get(active)?.content).not.toContain("alpha.example.com");
  expect(host.files.get(active)?.content).toContain("beta.example.com");
});

it("rejects duplicate host claims before staging and restores the last good config on reload failure", async ({
  expect,
}) => {
  const host = fakeContext();
  await boot(host);
  await routes.upsertSite(host.ctx, { site: alpha, incarnation: one });
  const previous = host.files.get(active)?.content;
  host.commands.length = 0;
  await expect(
    routes.upsertSite(host.ctx, {
      site: { ...beta, public: alpha.public },
      incarnation: two,
    }),
  ).rejects.toThrow(/duplicate|unique/i);
  expect(host.commands).toEqual([]);
  host.failNextReload();
  await expect(
    routes.upsertSite(host.ctx, { site: beta, incarnation: two }),
  ).rejects.toThrow(/restored the last good/);
  expect(host.files.get(active)?.content).toBe(previous);
  expect(host.files.has(`${active}.next`)).toBe(false);
  await expect(
    routes.observeSite(host.ctx, { site: alpha, incarnation: one }),
  ).resolves.toBe(true);
});

it("does not overwrite an existing configuration without explicit exact migration", async ({
  expect,
}) => {
  const host = fakeContext();
  host.files.set(active, { content: "existing config", identity: "1:1:1" });
  const spec = { configDirectory: directory };
  await expect(routes.apply(host.ctx, { spec })).rejects.toThrow(
    /explicit AppCaddy ingress migration/,
  );
  await expect(
    routes.apply(host.ctx, { spec, migrate: { sites: [alpha] } }),
  ).rejects.toThrow(/does not match/);
  expect(host.files.get(active)?.content).toBe("existing config");
});

it("omits sites with no exposure and disabled sites from the rendered routes", ({
  expect,
}) => {
  const rendered = renderInventory(
    InventorySchema.parse({
      sites: [
        { name: "metadata-only", enabled: true },
        alpha,
        { ...beta, enabled: false },
      ],
    }),
  );
  expect(rendered).toContain("alpha.example.com");
  expect(rendered).not.toContain("beta.example.com");
  expect(rendered).not.toContain("metadata-only");
});

it("migrates exact existing advertisements, permits exact seeding, and drains only the removed site", async ({
  expect,
}) => {
  const legacy = fakeContext();
  await boot(legacy);
  const sites = [alpha, beta].map((site) => ({
    ...site,
    tailnet: { ...site.public, host: `${site.name}.tailnet.ts.net` },
  }));
  await routes.upsertSite(legacy.ctx, { site: sites[0], incarnation: one });
  await routes.upsertSite(legacy.ctx, { site: sites[1], incarnation: two });
  const replacement = fakeContext();
  const previous = legacy.files.get(active)!;
  replacement.files.set(active, previous);
  for (const service of legacy.advertised) replacement.advertised.add(service);
  for (const [service, ports] of legacy.bindings)
    replacement.bindings.set(service, new Map(ports));
  replacement.start();

  await expect(routes.requireReady(replacement.ctx)).rejects.toThrow();
  await routes.apply(replacement.ctx, {
    spec: { configDirectory: directory },
    migrate: { sites },
  });
  await routes.finish(replacement.ctx);
  await routes.requireReady(replacement.ctx);
  expect(replacement.files.get(active)).toEqual(previous);
  expect([...replacement.advertised]).toEqual(["svc:alpha", "svc:beta"]);
  expect(replacement.commands).not.toContainEqual([
    "tailscale",
    "serve",
    "drain",
    "svc:alpha",
  ]);

  await routes.upsertSite(replacement.ctx, {
    site: sites[0],
    incarnation: one,
  });
  await routes.apply(replacement.ctx, { spec: { configDirectory: directory } });
  await routes.finish(replacement.ctx);
  await expect(
    routes.observeSite(replacement.ctx, { site: sites[0], incarnation: one }),
  ).resolves.toBe(true);
  await expect(
    routes.removeSite(replacement.ctx, { name: "alpha", incarnation: one }),
  ).resolves.toEqual({ outcome: "removed" });
  expect(replacement.commands).toContainEqual([
    "tailscale",
    "serve",
    "drain",
    "svc:alpha",
  ]);
  expect(replacement.commands).toContainEqual([
    "tailscale",
    "serve",
    "clear",
    "svc:alpha",
  ]);
  expect([...replacement.advertised]).toEqual(["svc:beta"]);
  expect(replacement.files.get(active)?.content).toContain(
    "beta.tailnet.ts.net",
  );
  expect(replacement.files.get(active)?.content).not.toContain(
    "alpha.tailnet.ts.net",
  );
});
