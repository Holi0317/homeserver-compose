# Model design principles

**Status:** Long-lived

This is the canonical guide for choosing model types, model boundaries, methods,
and resources in this repository. Future extensions and model definitions
should follow this document.

This document records stable model design decisions and should remain useful
after individual migrations are complete. The stable remote transport boundary
is documented in [`remote-execution.md`](./remote-execution.md).

## Evidence and vocabulary

The cloned `@adam/cfgmgmt` extension demonstrates the repository's supported
model namespace shape:

```text
@adam/cfgmgmt/file
@adam/cfgmgmt/directory
@adam/cfgmgmt/systemd
```

Its manifest maps nested source paths such as
`adam/cfgmgmt/systemd.ts` to those model types. `swamp model type search
cfgmgmt --json` confirms that multiple `/` segments are valid model type names.

Use the shape:

```text
@collective/domain/resource
```

The domain segment names the external system or family. The final segment names
the resource contract. A type name is user-facing API; choose it for long-term
clarity, not for a current implementation folder or method name.

## Core principles

### 1. One model type, one resource contract

A model instance should have one clear owner, identity, desired state, current
state, and lifecycle. Methods act on that resource; methods are not separate
model types.

Good examples:

```text
@adam/cfgmgmt/file
@adam/cfgmgmt/directory
@holi0317/systemd/unit
@holi0317/systemd/quadlet
@holi0317/postgres/database
```

Avoid a catch-all type with a large `kind` union when the kinds have different
paths, lifecycle rules, or state interpretation. Conversely, do not create a
new type for every filename extension when the resource contract and lifecycle
are the same.

### 2. Split types only when semantics split

Create separate types when at least two of these differ materially:

- global argument schema and required identity;
- desired-state invariants or validation;
- remote paths or ownership boundaries;
- generated resource names;
- lifecycle transitions or idempotency rules;
- resource/data schemas or failure interpretation;
- available methods and their meanings.

A split must remove ambiguity, not merely move a conditional into another file.
Raw systemd unit suffixes share one lifecycle and should remain one `unit` type.
Quadlet suffixes share one source-file contract and should remain one `quadlet`
type. Do not create `/service`, `/timer`, `/network`, or `/volume` types only
because those suffixes exist.

### 3. Prefer existing models before creating custom ones

Before adding a type:

1. Search the registry and local model catalog.
2. Describe candidate types and compare their methods and schemas.
3. Use an existing type when its resource contract fits.
4. Extend or request a missing capability when appropriate.
5. Create a custom extension only for the remaining gap.

`@adam/cfgmgmt/systemd` is the starting point for conventional systemd
services and unit files. Its `check` / `apply` / `restart` / `logs` shape and
compliance-oriented state resource are useful baselines. It is already used by
`models/bootstrap/journald-restart.yaml`.

Reuse is not a goal by itself. A custom type is justified when the existing
contract would require duplicated connection credentials, bypass the repository
`@swamp/ssh` fleet, misrepresent a different resource kind, or omit required
ownership and lifecycle behavior. The current Quadlet requirements are one
such gap. Do not copy `@adam/cfgmgmt/_lib/ssh.ts`; it implements a separate SSH
client. Use the shared adapter described in `remote-execution.md`.

### 4. Model desired state; make actions explicit

Declarative resources should converge toward desired state:

- `refresh` reports and records compliance without remote mutation;
- `apply` performs the minimum required in-place changes and records a fresh
  post-apply observation;
- `destroy` removes state owned by the model when destruction is meaningful.

Imperative operations such as `restart`, `rotate_password`, and `logs` may be
methods, but their descriptions and output must identify them as actions or
observations rather than convergence. A successful observation must not be
reported as a mutation merely because its command exited zero.

Models may use domain-specific names such as `deploy` when deployment is the
actual contract, but they must still distinguish desired state, current state,
and mutation boundaries.

### Desired lifecycle belongs in global arguments

Desired state is part of the model definition and should be available to every
method, so lifecycle requirements belong in global arguments rather than only
on `apply`. Invocation-specific consent and execution controls remain method
arguments.

For systemd-family models, use optional desired-state fields:

```ts
const GlobalArgsSchema = z.object({
  enabled: z.boolean().optional().describe(
    "If provided, converge whether the resource is enabled",
  ),
  state: z.enum(["running", "stopped"]).optional().describe(
    "If provided, converge the active state",
  ),
});
```

Omitted means leave that dimension unchanged. `enabled: false` means ensure
disabled; `state: "stopped"` means ensure inactive. This avoids ambiguous
boolean action flags such as `start: false`, which could mean either "do not
start" or "ensure stopped".

`allowRecreate` remains an `apply` method argument because it is explicit
per-invocation consent for a destructive operation, not desired resource
state.

### 5. Destructive replacement requires explicit consent

Some drift cannot be repaired in place. Examples include changing an immutable
resource identity, changing a systemd unit name, changing a Quadlet source name,
or replacing a resource whose only safe update is destroy-then-create. This is
analogous to Terraform replacement behavior.

Any model whose `apply` method can require destructive replacement MUST expose an
`allowRecreate` method argument:

```ts
const ApplyArgsSchema = z.object({
  allowRecreate: z.boolean().default(false).describe(
    "Permit destroy-then-create when the desired state cannot be applied in place",
  ),
});
```

The serialized model input uses the same camelCase spelling:

```yaml
methods:
  apply:
    arguments:
      allowRecreate: false
```

Rules:

1. The default is `false`.
2. The model must detect and classify replacement drift before mutating.
3. When replacement is required and `allowRecreate` is false, the method must
   fail without stopping, deleting, or partially replacing the resource.
4. The method must persist diagnostic state explaining that recreation is
   required and identify the old and desired identities where safe.
5. When `allowRecreate` is true, the method may perform an explicit
   destroy-then-create sequence and must record that replacement occurred.
6. Cleanup failures must fail the method and leave an actionable diagnostic
   resource; they must never be hidden as ordinary drift.
7. Models that can converge entirely in place should not add this flag merely
   for symmetry.

`allowRecreate` is a safety gate, not a request to recreate on every apply. The
normal path remains idempotent in-place convergence.

### 6. Resources are the durable contract

Every mutating or diagnostic method should write typed data answering:

- what resource was targeted;
- what desired state was evaluated;
- what current state was observed afterward;
- what changes were detected or applied;
- whether the result was compliant, applied, replaced, failed, or observed;
- what error and timestamp belong to the result.

Use stable resource names for the same logical resource. Do not put a random
operation ID in the primary state resource. Keep noisy command output in a
separate run or observation resource when it would make state comparison
unhelpful.

Never put credentials, private keys, database passwords, or sensitive command
arguments in resource attributes, tags, logs, or error messages.

### 7. One source of truth for transport

Model types describe remote resources, not transport implementations. Remote
custom models bind to the transport model: the `@swamp/ssh` fleet while the
swamp automation is live, the `Ssh` model on the Restate stack. They must not
create private SSH pools, invoke local SSH binaries, or duplicate
authentication, multiplexing, and retry policy.

Connection identity should be a reusable reference: a fleet/host reference on
the swamp stack, a named connection profile from `config/ssh.yaml` on the
Restate stack. Domain options such as system/user mode, container name,
database name, and resource paths remain in the owning model.

The transport model owns the connection configuration. A resource model names
a profile and calls the transport model; it never reads connection details
itself. See [`remote-execution.md`](./remote-execution.md) for the profile
contract and the concurrency rules.

### 8. Workflows orchestrate; models do not become workflows

A model method manages one resource and returns typed data. Workflows own
ordering, fan-out, dependencies, guards, and cross-model coordination.

Do not add a model type solely to sequence several existing methods. Do not hide
a multi-resource deployment graph inside a model whose resource identity is
unclear. If a model intentionally produces multiple resources, use a
well-defined factory contract and document each output identity.

### 9. Errors and expected non-zero exits are explicit

Schemas should reject invalid identities before remote work. Methods should
write diagnostic data before raising an error when the framework permits it.
Expected non-zero command exits must be explicit; never treat every non-zero
exit as success to make a probe convenient.

Replacement-required drift is a distinct error from an execution failure. It
should be queryable and actionable, not represented as a generic shell error.

### 10. Test the observable contract

Test model logic at three levels:

1. pure state and command builders without a host;
2. fake transport/context tests for resource, replacement, and error behavior;
3. one real smoke scenario through the declared fleet.

At minimum, replacement-capable models need tests for:

- no drift and ordinary in-place drift;
- replacement drift with the default false flag;
- replacement drift with `allowRecreate: true`;
- failure during destroy and failure during create;
- persisted diagnostic data for each failure transition.

A model is not complete when it only compiles; its observable data contract and
failure transitions must be verified.

## Systemd model family

The intended custom family is:

```text
@holi0317/systemd/unit
@holi0317/systemd/quadlet
```

`unit` owns one raw systemd unit or pre-existing conventional unit. `quadlet`
owns one Quadlet source file and its generated systemd unit. They share remote
transport and lifecycle helpers but do not share a `kind` union in their public
schemas.

A unit-name change is replacement drift because it changes the managed file
identity and potentially the generated runtime identity. The `apply` method
for both types must use the `allowRecreate` rule above. Ordinary content,
enablement, and active-state changes should remain in-place when systemd
supports them.

`@adam/cfgmgmt/systemd` remains a valid starting point and may continue to own
simple conventional systemd resources. The custom types exist when the
repository needs the fleet reference, Tailscale behavior, tracked-file
ownership, Quadlet semantics, readiness behavior, or replacement safety that
the existing type does not provide.

Do not add speculative types for logs, readiness, masks, presets, or drop-ins.
Create one only when it has independent desired state, ownership, and lifecycle
that cannot be represented clearly as a method/resource of `unit` or `quadlet`.

## PostgreSQL model family

The PostgreSQL model family owns separate, independently managed resources:

```text
@holi0317/postgres/role
@holi0317/postgres/database
@holi0317/podman/secret
```

`postgres/role` manages one cluster role and its password without persisting the
password. `postgres/database` manages one logical database owned by a single
`LOGIN` role. For existing databases, an ownership change reassigns objects owned
by the previous database owner in that database before changing the database
owner; it does not rewrite objects owned by unrelated roles or change ACLs.

The applications currently in scope perform schema migrations through their
normal database connection, so each application role is both its runtime role
and database owner. The model family intentionally does not expose speculative
reader, writer, or migrator abstractions.

`podman/secret` is independent of PostgreSQL. Application workflows may point
the role password and Podman secret value at the same vault expression, but
neither resource owns the other.

The bootstrap PostgreSQL role and database are adopted after the container is
ready. Bootstrap environment variables initialize an empty cluster only; live
role passwords are converged by the PostgreSQL role model.

Database replacement or destruction can destroy data. Destructive methods are
gated explicitly, and role destruction does not implicitly drop owned objects.

## Valkey model family

The shared Valkey instance is platform infrastructure owned by the
`models/apps/valkey/` resources: a data directory with an ACL bootstrap, the
private `valkey.network` bridge, the container, and a readiness probe. They
converge through the `machine-shared` workflow.

`@holi0317/valkey/user` owns one ACL user of the shared instance. Per-consumer
ACL users are the application isolation boundary: each consumer gets its own
username and vault-backed password (`~*` keys, `&*` channels, `+@all`
commands by default, overridable per instance). Passwords converge as SHA-256
hashes, so plaintext secrets never appear in remote command arguments, state
resources, or `users.acl`. The model authenticates over the container-local
Unix socket as the default user, mirroring how `postgres/role` uses the
container's local socket.

The default user carries the administrative credential (`valkey.admin-password`
in the vault) and is converged by the `valkey-default-user` model. Rotating it
follows the documented runbook: rotate the vault secret, delete
`/srv/persistent/valkey/data/users.acl`, re-apply `valkey-data-dir`, restart
`valkey.service`, then reconverge `machine-shared`. The bootstrap writes only
the password hash; the socket path still requires an authenticated ACL
connection, so there is no credential-free management path.

Each consumer is also allocated one logical database (Valkey's default 16
`SELECT` slots): 0 is reserved for the default/administrative user, consumers
take 1-15. The allocation is a declared field on the user model recorded in
its state resource; application wiring must connect to that index
(`redis://.../N`, `REDIS_DB`, `DBINDEX`, and so on). The server cannot pin a
user to a database — `SELECT` permission is all-or-nothing per user — so this
is a keyspace separation convention, not an enforcement boundary. It prevents
key collisions between consumers, scopes `FLUSHDB` to one consumer, and gives
per-database key counts in `INFO`. The ACL password remains the actual
isolation boundary.

Rejected alternative: separating consumers only by logical database numbers
behind one shared password (the legacy Ansible `redis`/`redict` role
approach). Any consumer holding that single credential could then read or
`FLUSHALL` every other consumer's keyspace, and rotation would couple all
consumers at once. Per-user ACLs keep rotation and blast radius per
application; logical databases layer keyspace separation on top of it.


## Restate resource definition API

Restate resource objects use `defineModel` from `src/lib/model.ts`. `refresh`
and `apply` are required top-level lifecycle handlers, `destroy` is optional
and top-level when the resource supports it. Put additional handlers under
`methods`.

```ts
export const file = defineModel({
  name: "File",
  spec: FileSpecSchema,
  snapshotSpec: ({ content, ...spec }) => ({
    ...spec,
    contentDigest: sha256(content),
  }),
  snapshotError: (error, spec) => modelErrorMessage(error, [spec.content]),
  description: "File resource kind",
  metadata: { owner: "lab" },
  refresh: {
    handler: async ({ ctx, key, spec }) => ({
      converged: true,
      observed: { digest: "..." },
    }),
  },
  apply: {
    args: FileApplyArgsSchema,
    handler: async ({ ctx, key, spec, args }) => ({ changed: false }),
  },
  destroy: {
    handler: async ({ ctx, key, spec }) => ({ destroyed: true }),
  },
  methods: {
    render: {
      handler: async ({ ctx, key, spec }) => ({ digest: "..." }),
    },
  },
});
```

- `name` supplies the Restate object name.
- `spec` is the Zod schema of the desired resource spec. Every method receives
  the validated spec, so desired state and destroy guards live in one place.
  If a resource uses worker-local inputs, `resolveSpec` can resolve them once
  for apply (including its post-apply refresh) or refresh. Use `ctx.run` for
  the read so replay sees the same input. Its result is used for snapshots;
  destroy and custom methods still receive the declared spec.
- `snapshotSpec` returns a safe projection for indefinite object-KV retention.
  Raw file/unit content, credentials, and other secrets must be omitted or
  replaced by digests. `snapshotApplyResult` can project sensitive apply
  results, and `snapshotError` must redact sensitive failure text.
- `refresh` reads actual remote state without mutating it and returns
  `{ converged, observed }`; `apply` converges the resource; `destroy` is
  optional. Custom handlers live under `methods`.
- `description`/`metadata`/`options` are forwarded to the Restate object and
  handlers as appropriate.

Each method receives `{ ctx, key, spec, args }`. `ctx` is the Restate object
context, `key` is the resource identity, `spec` is the validated desired spec,
and optional `args` contain per-invocation controls such as `allowRecreate`.
The Restate input is `{ spec, ...args }`, validated strictly.

### Persistent resource snapshots

Every refresh or apply writes `resource/current`, a versioned snapshot with:

- `desired`: the safe spec projection, its digest, and the time it was
  evaluated. This is the last requested desired state, not proof of a
  successful apply and never an implicit input to a later apply.
- `observation`: resource-specific observed data, convergence, observation
  time, and the desired-spec digest it describes. A digest mismatch marks the
  observation as stale after a newer spec or failed operation.
- `lastApply`: success/failure, completion time, and the projected result or
  sanitized error. Apply success alone is not convergence: the wrapper invokes
  the refresh implementation directly after mutation and records that actual
  post-apply observation. It must not call the same exclusive object through
  Restate, which would deadlock.

Refresh and apply are exclusive because they write state. The generated
`status` handler is shared and returns the latest snapshot without remote I/O.
A refresh failure leaves the previous observation and its original timestamp;
an apply failure preserves that observation while recording the new desired
spec and sanitized failure. Successful destroy clears only `resource/current`,
leaving resource-specific state such as Caddy's render/deployment records
untouched. Invocation history remains the audit trail.

Virtual-object state is retained indefinitely, unlike retained invocation
history. Do not persist raw specs or errors without considering secret
exposure. Existing objects appear after their first refresh or apply following
rollout.

List the live inventory without a separate registry or out-of-band object keys:

```sql
SELECT service_name, service_key, value_utf8
FROM state
WHERE key = 'resource/current';
```

A separate catalog is justified only for an ingress-facing inventory without
the admin API or richer indexing; a single global catalog object would add a
hot key and cross-object consistency concerns.

`methods` must not redefine `refresh`/`apply`/`destroy`/`status`; the helper
rejects those reserved names. Resource handlers keep remote observation,
durable `ctx.run` boundaries, and destructive-operation policy local.

## Definition of done for a new model type

- The type name identifies a stable resource contract.
- Existing registry and local models were searched and considered.
- The model owns one clear resource identity and lifecycle.
- Global arguments, method arguments, resources, and errors are typed.
- Declarative convergence is separated from imperative actions.
- Destructive replacement is impossible by default and gated explicitly when
  applicable.
- Remote transport is delegated to the repository's chosen adapter/model.
- Secrets are excluded from persisted and diagnostic data.
- At least one plausible alternative boundary was rejected in writing.
- Pure logic tests, fake-context tests, and a real smoke scenario exist where
  the model performs remote work.
- The manifest, model catalog, workflows, and design documentation agree.
