# Design: Shared remote execution for custom models

**Status:** Long-lived

This document defines the stable remote transport boundary for the Restate
stack. It is the permanent transport architecture and must not become a
checklist of temporary migration work.

The `Ssh` model (`src/resource/ssh/service.ts`) is the single transport owner. The
rule it enforces: the transport is a model, and domain models bind to it by
reference instead of opening connections themselves.

The Swamp stack it replaced is gone; there is no path back to it. The
Deno adapter package (`packages/remote-ssh`) that existed during the
migration was removed with it, and this document no longer describes it.

## Architecture

Remote-backed models follow this path:

```text
model method
  -> domain model (`SystemdUnit`, `File`, `CaddyConfig`, ...)
  -> `sshTarget(ctx, spec.ssh)`
  -> `ctx.objectClient(ssh, profile)`
  -> `Ssh` model
  -> ssh2 transport (`src/resource/ssh/transport.ts`)
  -> remote host
```

The `Ssh` model owns the connection profiles, the host key pinning, the
connection pool, the retry policy, and the durable execution of every
remote command.

## Remote execution substrate

Remote commands run through a small program on the target, not through the
target's login shell. The program is a single-file, stdlib-only Python 3
script that the transport installs on the target and verifies by sha256
before use.

The rules:

1. The transport installs the runner at a fixed path per target and compares
   the sha256 of the file in this repository with the digest on the target. A
   mismatch reinstalls the runner before the next invocation. On a privileged
   profile the path is root-owned and the digest is checked as root: a runner
   in a user-writable directory would be a privilege escalation.
2. Every invocation sends a constant command string, `exec python3 <runner
   path>`. No dynamic value ever appears in shell source.
3. The request travels on the channel's stdin as a length-prefixed JSON
   document: `{ v, argv, script?, env, cwd, umask, stdin, timeoutMs }`. The
   child's own stdin follows the request when the request asks for it.
4. `argv` executes the program directly, without a shell and without
   quoting. A request with a `script` stages it to a private temp file and
   replaces every `{0}` word in `argv` with the file's path. The controller
   resolves the interpreter first, like a GitHub Actions `shell:` value:
   the presets are `bash --noprofile --norc -e -o pipefail {0}` (the
   default), `sh -e {0}`, and `python3 {0}`; a custom value is an argv
   template with one `{0}` word. The runner never interprets a shell: it
   stages, substitutes the path, and execs. `$0` in a script names the
   staged file, and the staged file is removed once the child exits (a
   SIGKILLed runner can leak it, like any temp file in `/tmp`).
5. The result returns as a nonce-prefixed JSON trailer on stderr. The nonce
   comes from the request, so child output cannot be mistaken for the
   trailer.
6. The request carries a protocol version. A runner that reports a different
   version fails the invocation instead of guessing.
7. The profile's privilege wraps the runner process, `sudo -n python3 <runner
   path>`. The runner never escalates the command it runs.
8. The runner builds the child's environment from an explicit base (PATH,
   HOME, USER, LOGNAME, SHELL, LANG) and overlays the requested environment on
   it. The base does not come from the runner process, so a command behaves
   the same whether or not the profile is privileged: `sudo` resets the
   environment, and inheriting it would change HOME and PATH silently.

SSH environment requests are not part of this design. `AcceptEnv` defaults to
`TERM`, and the client sends environment requests without asking for a reply,
so the target drops them. The runner sets the environment of the child process
instead, which is how arbitrary environment reaches the command.

## Writing commands

`exec` and `pipeExec` take one GitHub Actions-style step object. The required
`run` field holds either `{ argv }` or `{ script, shell? }`. The script
interpreter defaults to `bash`; it can also be `sh`, `python`, or a custom argv
template with one `{0}` word. Both modes can set `env`, `cwd`, `umask`,
`timeoutSec`, and `okExitCodes` alongside `run`. `pipeExec` adds `stdin`; the
SSH profile still owns the target, privilege, and runner path.

Model authors compose a command in this order:

1. **Argv mode first.** Use `{ run: { argv: ["program", "arg"] } }` to execute one
   program directly. Dynamic arguments are separate argv words, not quoted
   fragments of shell source.
2. **Script mode means constant source.** Pass dynamic parameters in `env`,
   exactly like a GitHub Actions step. Never interpolate parameters into the
   script, even with `shlexQuote`. For a checked-in Python operation, ship the
   `.py` asset alongside the worker module, read it at module scope, and pass
   its contents as `{ run: { script, shell: "python" }, env }`. The runner stages the
   source as a file; don't put the source in a `python3 -c` argv argument.
3. **Bulk data and secrets travel on stdin** (`pipeExec`), never in argv,
   env, or script source.

Use argv mode for a dynamic argument list rather than interpolating it into a
script. `pipeExec` accepts either `stdin: { text, secretReferences? }` (bindings
for `{{secret:name}}` placeholders in `text`) or
`stdin: { secretRef, stripNewlines? }`. The SSH activity resolves references
inside the journaled activity and sends only the resulting bytes on stdin.
Literal text is passed unchanged; a single secret reference can explicitly
strip CR and LF (as Podman secret creation does). Templates preserve their
separators and newlines.

The runner is the transport's execution substrate and belongs to the
transport owner.

## Principles

### One transport owner

Model code must not invoke `ssh`, `scp`, `rsync`, or `tailscale` directly. It
must not create a private SSH pool or duplicate authentication and retry
logic. This keeps connection behavior, secrets, and audit records centralized
in the `Ssh` model.

### Domain policy stays local

The transport exposes primitives only. Systemd owns systemd paths, Quadlet
source handling, generated-unit mapping, readiness, enablement, and
tracked-file cleanup. PostgreSQL owns SQL, Podman commands, database
lifecycle, and secret rotation.

If a helper mentions `systemctl`, Quadlet, PostgreSQL, Podman, or a
domain-specific path, it belongs in that domain model or its private helper,
not in the transport.

### Bind the target once

Remote model schemas expose one reusable target reference. The resource spec
names a connection profile, and the profile carries the transport settings:

```yaml
ssh: athena            # profile name from config/ssh.yaml
```

`config/ssh.yaml` is the deployment configuration of the transport. It holds
one entry per profile (host, port, user, pinned host key fingerprint,
privilege) and the `defaultProfile` used by resources that name none.
Profiles are configuration, not code: adding a host is an edit of that file,
validated when it is loaded.

### The `Ssh` model

The `Ssh` model is a Restate virtual object. Its key is the profile name and
its spec names the profile:

```text
Ssh/athena/exec   spec: { profile: "athena" }
```

Rules:

1. The model resolves the profile itself. Only the name crosses the call
   boundary; the connection details stay in the configuration.
2. The resolution runs inside `ctx.run`, so the journal records which host a
   command ran against and a replay uses the recorded profile even when
   the configuration changed since.
3. The remote command runs inside `ctx.run` of the `Ssh` model. A resource
   model therefore never wraps a remote call in its own `ctx.run`; it calls
   the `Ssh` model and the transport work is journaled there.
4. The remote methods (`exec`, `pipeExec`, `writeFile`) are shared handlers.
   They run concurrently for the same profile, like the connection pool they
   use. `refresh` and `apply` own the profile key while they run.
5. A resource model binds the transport with `sshTarget(ctx, spec.ssh)`. The
   helper hides the client construction; the dependency on the `Ssh` model
   stays visible in the invocation graph.
6. A profile that is not configured fails permanently with a message that
   names the configured profiles.
7. The connection establishment has its own limit, `connectTimeoutSec` in
   the profile (default 30s). It covers connecting, the key exchange, and
   the authentication, and it is independent of the timeout of a remote
   command. Tailscale SSH authenticates interactively, so the window has to
   be long enough to complete that authentication. When the limit is
   reached, the connection fails with a message that names the target and
   says that the host may require interactive authentication: the failure
   needs attention, and the retry of the invocation opens a fresh window
   for it.
8. Privilege belongs to the profile. The profile's `sudo` flag decides
   whether remote commands run through `sudo -n`, and it is the only source
   of privilege: a command runs with the privilege of its connection, and no
   command asks for more or for less.
9. A resource spec carries no privilege of its own. The caddy config, file,
   podman secret, postgres, and systemd resources dropped their `sudo` field,
   so the profile decides their privilege and a new resource cannot inherit a
   broken default. The `Ssh` model dropped it as well: its command arguments
   carry no `sudo`, so the privilege of a command is the privilege of the
   connection it runs on.
10. A file carries its ownership explicitly. The file resource requires the
    numeric owner and group of the file it writes, so a file never ends up
    owned by the SSH user by accident: the build context that the container
    build reads is root-owned, and a file the SSH user owns would be a file
    the SSH user could rewrite.

### Expected non-zero exits are explicit

A non-zero exit is a failure unless the caller supplies an explicit
`okExitCodes` policy: a list of integers from `0` to `255`, or `"any"`.
A signal or timeout still fails. Probes such as `systemctl is-active` may
treat a state exit as a valid answer, but that choice belongs to the domain
operation.

### Secrets never become transport metadata

Passwords, private keys, and database credentials enter through 1Password
references resolved inside the consuming run step. They must not appear in
`RemoteRunResult`, command arguments, resource attributes, tags, debug logs,
temporary file names, or constructed errors. Shell and SQL quoting remain
mandatory at their respective domain boundaries. Secret payloads travel on
the channel's stdin, never in argv or env.

Commands that consume secrets must emit only safe metadata on success. SSH
scrubs verbatim echoes from successful stdout and discards stderr, unsuccessful
stdout, and raw transport exceptions before the Restate journal.

### Remote work remains auditable and testable

Every remote operation goes through the `Ssh` model, so its per-host outcome
is available to workflows and reports. Domain methods compose those
operations into idempotent actions and write their own typed resources.

The transport is testable behind the `SshTransport` interface: model tests run
against a fake transport without a network, and the ssh2 layer is exercised
against a local fake SSH server that runs the real runner. Domain tests
assert generated commands and resource transitions without a network. One
real smoke scenario through the configured profile remains required before
relying on a new remote model.

## Deploying incompatible request changes

The step with a `run` field is the Restate API, not the runner's wire format.
Journaled requests using an older shape cannot replay against the new worker.
Pause new submissions and use Restate's invocation list to drain outstanding
work, including upstream workflows and model calls that could still emit or
replay an old SSH request:

```sh
pnpm exec restate sql "SELECT id, target, status FROM sys_invocation WHERE status <> 'completed';"
```

In a watched checkout, stop the worker after draining and before switching
source. Start the new worker with its checked-in script assets and register
it before resuming submissions with updated callers. If you cannot drain the
affected invocations, postpone the cutover. Registering at a new URL alone
does not prevent an old workflow from issuing a fresh call to `Ssh`.

## Replacement and transport interaction

The transport layer never decides whether a resource must be recreated. That
is domain state logic. A model compares desired and current state, classifies
replacement drift, and applies the permanent rule from
[`model-design-principles.md`](./model-design-principles.md):

- `allowRecreate` defaults to false;
- replacement-required drift fails before destructive work unless explicitly
  allowed;
- the domain model records the replacement and its old/new identity.

The transport only executes the ordered operations requested by the domain
model and propagates failures.
