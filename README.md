# Ansible playbooks for building homelab

The repository is named with compose as the server was built with docker compose.
Now it has fully migrated to ansible. For the old docker compose files, check
the git tree at [5112411c].

[5112411c]: https://gitlab.com/holi0317/homeserver-compose/-/tree/5112411ceddd0e08aea83dda6cbb7b549e282f96

# Off-swamp tooling (in progress)

The swamp CLI is being replaced. The latest swamp release requires an
interactive cloud login for core operations, so the automation moves to a fully
controlled stack built on Restate ([restatedev/restate]). The migration is
tracked in beads under `lab-vwd` (`bd show lab-vwd.1`); the pinned pre-login
swamp binary stays as the rollback path until cutover.

[restatedev/restate]: https://github.com/restatedev/restate

Stack and decisions (POC = `lab-vwd.1`):

- **Node.js + tsx via pnpm**. TypeScript 6, not tsgo (v7) — editor support not
  migrated yet. Project lives at the repo root (`src/`, `tsconfig.json`);
  `deno.json` excludes `src/` so the deno LSP does not claim it.
- **mise** manages node, pnpm, deno, and local CLI tools. **Restate itself is a
  pnpm dependency** (`@restatedev/restate` CLI + `@restatedev/restate-server`
  server), not managed by mise: mise kept mis-selecting the
  `restatectl` asset for this release.
- **pitchfork** runs the daemons (`pitchfork.toml`):
  - `restate`: `restate-server --base-dir .restate`
  - `worker`: `tsx watch src/worker.ts`, HTTP/2 (h2c) service endpoint on 9080
  - restate ingress :8080, admin + web UI :9070.
- **SSH transport**: `ssh2` reuses the selected SSH connection and pins its
  ED25519 host key. Resource specs select the transport with `ssh` (default
  `athena`); file content is staged over SFTP before remote `mv`/`chmod`.
  Remote commands use pinned `/bin/sh -c` by default; `ShellSpec` can set the
  shell binary, environment, working directory, and octal umask. With `sudo`,
  `sudo -n` wraps the selected shell invocation, not the raw command.
- **State**: the restate journal and all durable state live under `.restate/`
  (gitignored). Virtual-object KV state will be treated as per-instance state
  ("terraform-state-like"). Backup/restore of `.restate` is deferred.
- **Dropped from swamp scope**: scheduled workflows and reports. Observability
  is restate's admin UI/logs. TypeScript services keep the swamp model shape
  (zod-typed, idempotent `check`/`apply`).
- **Secrets rule**: 1Password (`op` CLI) lookups must happen inside the same
  `ctx.run` step that consumes them. `ctx.run` outputs are journaled to
  `.restate/`, so secrets must never be a run step's return value.

Everyday commands:

```sh
mise install                      # tool toolchain
pnpm install                      # deps incl. restate binaries
pitchfork start restate worker    # start local control plane
pnpm typecheck && pnpm lint && pnpm format:check
```
