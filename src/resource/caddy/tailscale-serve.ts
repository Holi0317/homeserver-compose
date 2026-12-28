import { TerminalError, type ObjectContext } from "@restatedev/restate-sdk";
import * as z from "zod";
import { systemdUnit, type UnitApplyResult } from "../systemd/unit.ts";
import type { BoundBase, Exec } from "./deployment.ts";
import type { Inventory } from "./schema.ts";

export function services(inventory: Inventory) {
  return new Map(
    inventory.sites.flatMap((site) => {
      if (!site.enabled || !site.tailnet) return [];
      const host = site.tailnet.host.toLowerCase();
      return [[`svc:${host.split(".", 1)[0]}`, host] as const];
    }),
  );
}

type Services = Map<string, string>;
const endpoints = [
  {
    front: "443",
    protocol: "https",
    flag: "HTTPS",
    backend: "127.0.0.1:18080",
  },
  { front: "80", protocol: "http", flag: "HTTP", backend: "127.0.0.1:18081" },
] as const;
const ServeStatus = z.object({
  Services: z.record(z.string(), z.unknown()).optional(),
});
const ServePrefs = z.object({
  AdvertiseServices: z.array(z.string()).nullish(),
});
const ServeService = z.strictObject({
  TCP: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  Web: z
    .record(
      z.string(),
      z.strictObject({
        Handlers: z.record(z.string(), z.record(z.string(), z.unknown())),
      }),
    )
    .optional(),
  Tun: z.literal(false).optional(),
});

function parse<T extends z.ZodType>(schema: T, raw: string): z.output<T> {
  try {
    return schema.parse(JSON.parse(raw));
  } catch {
    throw new TerminalError(
      "Could not verify local Tailscale Serve configuration",
    );
  }
}

export async function inspectServe(exec: Exec) {
  const status = await exec({
    run: { argv: ["tailscale", "serve", "status", "--json"] },
  });
  const prefs = await exec({ run: { argv: ["tailscale", "debug", "prefs"] } });
  return {
    services: new Map(
      Object.entries(parse(ServeStatus, status.stdout).Services ?? {}),
    ),
    advertised: new Set(
      parse(ServePrefs, prefs.stdout).AdvertiseServices ?? [],
    ),
  };
}

interface ServeState {
  services: Map<string, unknown>;
  advertised: Set<string>;
}

function livePorts(
  state: ServeState,
  service: string,
  host: string,
): Set<string> {
  if (!state.services.has(service)) return new Set();
  const parsed = ServeService.safeParse(state.services.get(service));
  const conflict = () =>
    new TerminalError(
      `Unexpected Tailscale Serve configuration for ${service}`,
    );
  if (!parsed.success) throw conflict();
  const { TCP = {}, Web = {} } = parsed.data;
  const present = new Set<string>();
  for (const { front, flag, backend } of endpoints) {
    const listener = TCP[front];
    const web = Web[`${host}:${front}`];
    if (!listener && !web) continue;
    if (
      !listener ||
      Object.keys(listener).length !== 1 ||
      listener[flag] !== true ||
      !web ||
      Object.keys(web.Handlers).length !== 1
    )
      throw conflict();
    const root = web.Handlers["/"];
    if (
      !root ||
      Object.keys(root).length !== 1 ||
      root.Proxy !== `http://${backend}`
    )
      throw conflict();
    present.add(front);
  }
  if (
    present.size !== Object.keys(TCP).length ||
    present.size !== Object.keys(Web).length
  )
    throw conflict();
  return present;
}

export function serveMatches(
  state: ServeState,
  want: Services,
  removed: Services = new Map(),
) {
  for (const name of removed.keys()) {
    if (state.services.has(name) || state.advertised.has(name)) return false;
  }
  for (const [name, host] of want) {
    if (
      !state.advertised.has(name) ||
      livePorts(state, name, host).size !== endpoints.length
    )
      return false;
  }
  return true;
}

export function checkServeTransition(
  state: ServeState,
  before: Services,
  next: Services,
) {
  for (const [name, host] of before) {
    if (next.has(name) && next.get(name) !== host) {
      throw new TerminalError(
        `Withdraw the old tailnet host before reusing ${name}`,
      );
    }
    livePorts(state, name, host);
  }
  for (const name of next.keys()) {
    if (
      !before.has(name) &&
      (state.services.has(name) || state.advertised.has(name))
    ) {
      throw new TerminalError(
        `Existing Tailscale Serve configuration is not part of ingress: ${name}`,
      );
    }
  }
}

export function difference(before: Services, next: Services) {
  return new Map([...before].filter(([name]) => !next.has(name)));
}

export async function withdrawServe(
  exec: Exec,
  state: ServeState,
  removed: Services,
) {
  for (const [name, host] of removed) {
    livePorts(state, name, host);
    if (state.advertised.has(name))
      await exec({ run: { argv: ["tailscale", "serve", "drain", name] } });
    if (state.services.has(name))
      await exec({ run: { argv: ["tailscale", "serve", "clear", name] } });
  }
}

function publishCommand(name: string, endpoint: (typeof endpoints)[number]) {
  return [
    "tailscale",
    "serve",
    `--service=${name}`,
    `--${endpoint.protocol}=${endpoint.front}`,
    endpoint.backend,
  ];
}

export async function publishServe(
  exec: Exec,
  state: ServeState,
  desired: Services,
) {
  for (const [name, host] of desired) {
    const live = livePorts(state, name, host);
    for (const endpoint of endpoints) {
      if (!live.has(endpoint.front))
        await exec({ run: { argv: publishCommand(name, endpoint) } });
    }
    if (!state.advertised.has(name))
      await exec({ run: { argv: ["tailscale", "serve", "advertise", name] } });
  }
}

/** Reassert the last committed list when tailscaled/Caddy starts on this host. */
export async function installServeUnit(
  ctx: ObjectContext,
  base: BoundBase,
  desired: Services,
): Promise<UnitApplyResult> {
  // In-flight removal is driven by the reconciler. In particular, do not stop
  // or restart the old unit during migration: its ExecStop clears every site.
  const start = [...desired.keys()]
    .sort()
    .flatMap((name) =>
      endpoints.map(
        (endpoint) =>
          `ExecStart=/usr/bin/${publishCommand(name, endpoint).join(" ")}`,
      ),
    );
  const content = `[Unit]
Description=Advertise Caddy tailnet sites
Wants=caddy.service tailscaled.service
After=caddy.service tailscaled.service
Requires=caddy.service
[Service]
Type=oneshot
RemainAfterExit=yes
${start.join("\n")}${start.length ? "\n" : ""}ExecStart=/usr/bin/tailscale serve status --json
[Install]
WantedBy=multi-user.target
`;
  return await ctx.objectClient(systemdUnit, "tailscale-serve.service").apply({
    spec: {
      ssh: base.ssh,
      enabled: true,
      state: "running",
      preventDestroy: true,
      content,
    },
  });
}
