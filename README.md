# Ansible playbooks for building homelab

The repository is named with compose as the server was built with docker compose.
Now it has fully migrated to ansible. For the old docker compose files, check
the git tree at [5112411c].

[5112411c]: https://gitlab.com/holi0317/homeserver-compose/-/tree/5112411ceddd0e08aea83dda6cbb7b549e282f96

# Off-swamp tooling

The swamp CLI has been fully replaced. It hard-required an interactive cloud
login for core operations, so the automation moved to a fully controlled stack
built on Restate ([restatedev/restate]). The migration was tracked in beads
under the `lab-vwd` epic; every per-app wave is ported and live-verified, and
the composed Machine root workflow is registered but has not been live-run
yet. The swamp-era rollback path is retired (2026-12-24): the pinned swamp
`.swamp/` state, `models/` + `workflows/` YAML, and `extensions/` are removed
from the repo (archived one directory up as
`swamp-archive-20261224.tar.gz`). Rollback is now git history plus the
Restate journal; there is no second stack to reconverge from.

[restatedev/restate]: https://github.com/restatedev/restate

Stack and decisions (POC = `lab-vwd.1`):

- **Node.js + tsx via pnpm**. TypeScript 6, not tsgo (v7) — editor support not
  migrated yet. Project lives at the repo root (`src/`, `tsconfig.json`);
  `deno.json` excludes `src/` so the deno LSP does not claim it.
- **mise** manages node, pnpm, deno, and local CLI tools. **Restate itself is a
  pnpm dependency** (`@restatedev/restate` CLI + `@restatedev/restate-server`
  server), not managed by mise: mise kept mis-selecting the
  `restatectl` asset for this release.
- **hk** runs the pre-commit gate (`hk.pkl`): eslint, prettier, tsc, vitest, and
  `mise fmt` over the node project. The JavaScript tools run through
  `pnpm exec`, so nothing from `node_modules/.bin` has to be on `PATH`. Run the
  same checks by hand with `hk check --all`, or `mise run check`.
- **pitchfork** runs the daemons (`pitchfork.toml`):
  - `restate`: `restate-server --base-dir .restate`
  - `worker`: `tsx watch src/worker.ts`, HTTP/2 (h2c) service endpoint on 9080
  - restate ingress :8080, admin + web UI :9070.
- **SSH transport**: the `Ssh` model (`src/resource/ssh/service.ts`) owns the
  transport. Connection profiles are deployment configuration in
  `config/ssh.yaml` (host, port, user, pinned ED25519 host key, connection
  window); a resource spec selects one with `ssh` (default: the configured
  `defaultProfile`). `src/resource/ssh/transport.ts` is the transport implementation behind
  the model: it reuses the selected SSH connection, pins the host key, and
  stages file content over SFTP before a remote `mv`/`chmod`. The connection
  establishment is limited by `connectTimeoutSec` (default 30s), independently
  of the timeout of a remote command, because Tailscale SSH authenticates
  interactively. Remote commands use pinned `/bin/sh -c` by default;
  `ShellSpec` can set the shell binary, environment, working directory, and
  octal umask. The privilege of the connection belongs to the profile: a
  profile with `sudo: true` runs its remote commands through `sudo -n`, which
  wraps the selected shell invocation, not the raw command. A command may ask
  for less privilege than the profile grants; it may never ask for more.
- **State**: the restate journal and all durable state live under `.restate/`
  (gitignored). Virtual-object KV state will be treated as per-instance state
  ("terraform-state-like"). Backup/restore of `.restate` is deferred.
- **Dropped from swamp scope**: scheduled workflows and reports. Observability
  is Restate's admin UI/logs.
- **Model services**: each resource kind is an explicit Restate virtual object;
  instances are keyed by resource identity and retain state in object KV.
  Define resources with `defineModel`: the model declares the object name, the
  Zod schema of the desired resource spec, a safe spec projection for
  snapshots, and the lifecycle handlers — `refresh` and `apply` are required,
  `destroy` is optional, extra handlers live under `methods`. Every handler
  receives `{ctx, key, spec, args}`; the
  Restate input of a method is `{spec, ...args}`, and `args` is absent when
  the method declares no args schema. `description`, `metadata`, and Restate
  object options are forwarded to the Restate object and handlers.
  A custom method may declare `kind: "shared"`: shared handlers run
  concurrently for the same object key instead of queueing behind each other,
  and they cannot write object state. The lifecycle handlers stay exclusive.
  Handlers retain strict Zod validation and model-owned durable execution.
  Refresh records the latest safe desired-spec projection and observed state;
  apply records its outcome and performs a post-apply refresh. The generated
  shared `status` handler reads this `resource/current` snapshot without
  remote I/O, and successful destroy removes it. Resource-specific KV remains
  under the owning model.
- **Remote activities**: `src/resource/ssh/service.ts` is the SSH model; the
  remote operations of the `Ssh` model run inside its own `ctx.run`, so every
  remote command is a durable, attributed invocation (`Ssh/<profile>/exec`).
- **Secrets**: resource `secretRef` fields and template maps use logical names
  such as `valkey/admin-password`: slash-separated nonempty segments of
  lowercase ASCII letters and digits, with single hyphens between alphanumeric
  groups. The 1Password adapter joins segments with dots and reads the
  `password` field in the `homelab` vault. Name read inputs `secretRef` or
  `…SecretRef`, and write targets `…SecretDestination` (for example,
  `clientSecretDestination`). Both use the same logical reference format.
  Resolve inside the consuming activity; never return plaintext from `ctx.run`.
  `src/template/` renders placeholders using bindings and a resolver supplied
  by the caller; `src/secrets/` owns logical references and provider access.
  For container-consumed credentials the preferred mechanism is a
  `PodmanSecret` resource plus a quadlet `Secret=` directive (caddy is the
  reference: `src/app/caddy/cloudflare-secret.ts` + `container.ts`). Apply is
  an unconditional `podman secret create --replace`, so any workflow re-run
  converges rotated values; `type=env`/`type=mount` values reach a container
  only on its next start, and restarts are opt-in per workflow call site
  (grafana restarts each run; postgres/zitadel/jellyfin never). The
  `{{secret:name}}` placeholders plus a `secretReferences` map remain the
  sanctioned fallback for host-kernel consumers (CIFS credentials and
  mounts), for valkey until lab-vwd.23 lands, and per-value where the
  consumer cannot take an env-injected secret (grafana's telegram contact
  point re-types numeric values; zitadel's start-from-init rejects the
  no-admin granular DB env form): the SSH write activity resolves the
  template without journaling rendered content, and refresh re-resolves and
  digests it, so value rotation shows as drift and apply reconciles. File
  specs may also declare octal `mode` and numeric `owner`/`group` IDs;
  refresh checks that metadata alongside the rendered content digest.
  For checked-in UTF-8 assets, set `sourcePath` instead of `content`, using a
  path relative to `files/` (for example, `grafana/host-overview.json`). The
  worker reads the asset on apply or refresh. Absolute paths, `..` segments,
  and symlinks that resolve outside `files/` are rejected.
- **Ghostty terminfo**: machine bootstrap stages the checked-in source and
  recompiles it with `tic` on every run. Run bootstrap again after correcting
  a compilation failure.

```sh
mise install                      # tool toolchain
pnpm install                      # deps incl. restate binaries
pitchfork start restate worker    # start local control plane
pnpm test && pnpm typecheck && pnpm lint && pnpm format:check
```

For local secret reads, set `OP_SERVICE_ACCOUNT_TOKEN` under `[env]` in your
untracked `mise.local.toml` and restart the Pitchfork worker. Use a service
account scoped to the `homelab` vault. The worker does not fall back to your
personal 1Password session when the token is missing.

## Restate CLI

Use the TypeScript CLI to invoke migrated Restate model handlers and workflows,
and inspect invocation status:

```sh
pnpm lab --help
pnpm lab model File /etc/example.conf refresh --input-file ./file-spec.json
pnpm lab model File /etc/example.conf status
pnpm lab workflow AppCaddy caddy-deploy-20261016 --input '{"restartContainer":false}'
pnpm lab runs
pnpm lab status <invocation-id>
pnpm lab kill <invocation-id>
pnpm lab purge <invocation-id>
pnpm lab state wipe File /etc/systemd/system/httpbin.container
```

Workflow `run` handlers are submitted asynchronously by default and return an
invocation ID; use `--wait` to wait for a result. A workflow ID is single-use.
Model `refresh` handlers do not mutate the remote resource, but they update the
persistent snapshot; `status` only reads its last observation. The CLI does not
generate an apply plan. Set `LAB_INGRESS_URL` and `LAB_ADMIN_URL` to override
the local Restate endpoints.

Dev-cycle reset without wiping `.restate`: `kill` force-finalizes a corrupted
or zombie invocation (completed-with-failure), `purge` then clears its journal,
and `state wipe` resets a single virtual-object instance's KV state while
retaining its metadata. A workflow id is single-use, so prefer bumping the
run id in the workflow key over killing healthy runs.

List every resource that has a snapshot through Restate introspection:

```sh
restate sql "SELECT service_name, service_key, value_utf8 FROM state WHERE key = 'resource/current';"
```

Virtual-object snapshots are retained indefinitely. Models must redact secret
spec fields and stored errors rather than persisting raw invocation content.
