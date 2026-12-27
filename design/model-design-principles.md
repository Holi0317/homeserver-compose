# Model design principles

This is the design guide for Restate resource models. A **model** defines how
one kind of resource behaves. A **resource** is a keyed instance of that model.
A **workflow** coordinates resources to deploy an application or a machine.

Model definitions live in `src/resource/`, instance declarations and workflows
in `src/app/`. Register each Restate service in `src/worker.ts`. The shared
model API is [`defineModel`](../src/runtime/model.ts).

Resource-applying workflows declare models through `defineWorkflow`; the
workflow name owns the resulting inventory, regardless of run ID or parent.
Managed retirement is opt-in by kind and remains blocked where exact identity,
consumer safety, or permission cannot be verified.

## Choosing a resource boundary

Give each kind one clear identity, desired state, observation and lifecycle.
Name it for the resource, not the operation. `PostgresRole` and
`PostgresDatabase` are separate kinds because they have independent identities,
invariants and removal rules. Creating a database isn't a method on its owner.
Conversely, a restart is an action on `SystemdUnit`, not a resource in its own
right.

Before adding a kind, check whether an existing model can express the same
contract. Split kinds when their identities, validation, managed artifacts,
lifecycle or failure semantics materially differ. A different file extension
or command alone isn't a reason to split. Keep domain-specific helpers beside
the model rather than branching on resource kind in `defineModel`.

### Identity and scope

The Restate object address is the pair **(model name, key)**. An exclusive
handler serializes work at that address, not across every object that touches
the same host. A workflow run ID is not part of a resource's identity.

Distinguish the address from the external object it selects. `File` uses the
key as a path on a particular SSH target. `ZitadelOidcApp` resolves a project
and application on a particular API instance. A key alone cannot tell us which
server to contact or whether an application with the same name has been
recreated. Use stable keys and do not reuse an address for a different target.

Managing a property of an object does not imply ownership of the whole object.
Two examples use the same `SystemdUnit` model:

- [`journaldUnit`](../src/app/machine/units.ts) declares that
  `systemd-journald.service` should be running on `athena`. The OS supplies the
  unit file. The workflow neither supplies content nor manages enablement.
  Withdrawing this assertion does not mean “stop journald”.
- [Grafana](../src/app/grafana/container.ts) supplies `grafana.container`,
  enables it and requests a running service. The Quadlet source, generated
  `grafana.service` and enablement links are related. The database, mounted
  secrets and networks are separate resources, not artifacts of the unit.

### What to persist for management

Keep the workflow's **claim** (owner, kind, resolved target, key and resource
version) separate from its inspection snapshot. The owner is the workflow
service and deployment target, not a particular run or parent workflow.

The model supplies a validated **binding** at apply time:

- **External**: the workflow manages an assertion, not the underlying object.
  Journald is external even if apply started it.
- **Owned**: record exactly which artifacts may be removed. Use a minimal,
  typed `destroySpec` projection when the key and target are insufficient:
  for example, the Quadlet source path, generated service and enablement links,
  or a Zitadel organization, project ID and application ID.

Use the key directly where sufficient, such as a canonical file path, but
also retain the evidence needed to detect replacement (a provider ID or a
verified file fingerprint, for example). Never rebuild a spec from a snapshot
or ask the workflow to supply deletion coordinates. A path alone is not proof
of ownership. Unknown ownership blocks cleanup; it is not an external binding.

## Restate resource definition API

`defineModel` creates a virtual object. `name` is the Restate service name;
`spec` is the Zod schema for desired state. `refresh` and `apply` are required;
`destroy` is optional. Put domain-specific handlers under `methods`. The names
`refresh`, `apply`, `destroy`, `status`, and the managed lifecycle routes are
reserved.

A workflow addresses the resource by key and supplies an explicit spec:

```ts
await ctx.objectClient(systemdUnit, journaldUnit.key).apply({
  spec: journaldUnit.spec,
  action: "restart",
  force: true,
});
```

Handlers receive `{ ctx, key, spec, args }`. The wire input is strictly
validated as `{ spec, ...args }`. A method declares its own `args` schema;
without one it has no `args`. The generated `status` handler needs no spec.
`description`, `metadata` and `options` configure the Restate object and its
handlers, not the desired state of a particular instance.

### Opt-in managed calls

An opted-in model accepts `applyManaged({ owner, expectedVersion, input })`,
where `input` is the same envelope as standalone `apply`. Use
`expectedVersion: null` for an unclaimed resource. `ownershipStatus` reads the
current claim without remote I/O. Refresh still only updates the inspection
snapshot. Standalone mutations are rejected while a claim exists.

The managed result separates `converged` from the claim's readiness for
retirement. `destroyManaged` and `forgetManaged` take an explicit `{ owner,
target, version }` from that claim. Cleanup can forget only verified external
assertions; a blocked destroy does not fall back to forget. `AptPackages`
retirement leaves installed packages alone and does not contact SSH.

Managed `File` retirement uses the bound target, canonical key and file
identity, not the desired contents or its secret references. Applying over an
existing path does not grant deletion rights. Paths through symlinks and files
with multiple hard links are refused. Coordinate separately with anything that
writes the same path outside the File model.

For `SystemdUnit`, a process-only declaration can be forgotten without
stopping or disabling the unit. Owned retirement checks the source and
running unit identity, stops the unit, removes only its recorded enablement
links, and verifies absence after daemon reload. It does not use
`systemctl disable` to remove additional links or follow `Also=`. The default
source protection remains in effect. Quadlet networks remain blocked until
live consumer checks are available.

`overrideApply` uses the same claim coordinates plus the apply `input` and an
audit reason. It is reserved for operators with trusted worker ingress access.
It advances the version and freezes cleanup even if the override reports
convergence. Only a subsequent managed apply can reconcile the claim.

## `apply`: reconcile a declaration

Reconcile only the properties the caller declared. Return a typed result that
distinguishes an actual change from an already satisfactory target. The
wrapper calls the refresh implementation directly with the same resolved spec
after mutation. Calling the same exclusive object through a Restate client
would deadlock.

Put durable intent in `spec` and invocation-specific controls in method
arguments. For `SystemdUnit`, omitting `enabled` or `state` leaves that
property unmanaged. `enabled: false` means ensure disabled; `state: "stopped"`
means ensure inactive. Neither means “skip this step”. A restart is a one-time
action. `force` allows that action even if the definition did not change;
it does not authorize deleting the unit.

### Claims and partial progress

Check the owner, resolved target and expected version in the exclusive handler
before side effects. Reserve the identity during work so a competing writer
cannot take over after a partial failure. Allow standalone use of unclaimed
resources. Reject a different target at the same address and collisions with
another resource's internal artifacts.

A managed apply declares the resource even on a no-op. Record repeated calls
once, at first dispatch. An existing object matching the spec does not by
itself confer deletion rights: require evidence of creation or explicit
adoption of its exact identity before recording it as owned.

Distinguish the declaration from convergence. If post-apply refresh reports
drift, keep the claim and report `converged: false`; do not promote that run
as a complete cleanup baseline. On failure, cancellation or an uncertain
remote outcome, retain provisional work for reconciliation. Never discard a
previous binding merely because a later apply omitted a managed property.

### `allowRecreate`: destructive replacement

Prefer in-place convergence. A model that needs to destroy and recreate an
object to satisfy a spec must identify that drift **before** destructive work
and require explicit `allowRecreate` consent on that apply, defaulting to
`false`. This is a design rule for replacement-capable models, not a flag
provided by `defineModel` to every kind.

Without consent, report why replacement is required and the old and desired
identities where safe. With consent, record the replacement and surface any
failure during removal or creation. Consent does not force replacement when an
in-place update is possible. A model may reject an unsupported change outright:
`PostgresDatabase` rejects an encoding change rather than dropping data.

Changing a Restate key addresses a **different** instance. Applying
`new.service` cannot infer that it replaces `old.service`. Do not search for a
similar resource and delete it. A domain operation that preserves data, such
as a database rename, is different from dropping and recreating a database.

## `refresh`: observe the target

Read the target without mutating it. Return `{ converged, observed }` for the
declared properties. Distinguish a confirmed missing object from a failed
probe. Preserve the previous observation and timestamp on failure. The handler
is exclusive because it writes an inspection snapshot, not because it claims
the resource. Never acquire, transfer or expand deletion rights on refresh.

## `status`: read the snapshot

The generated shared handler returns `resource/current` without remote I/O.
It may be stale or absent. Use `refresh` for a current observation. Workflow
membership and pending cleanup belong to the owner, not to this snapshot.

## `destroy`: ensure owned artifacts are absent

Destroy is **not the inverse of apply**. Removing an owned file means that
file is gone, not that its previous bytes have been restored. Destroying a
Quadlet means its owned runtime, enablement links and source are gone, not
that every effect of running the service has been undone. Never delete its
mounted data, credentials or shared network by implication.

Implement one postcondition per kind. Only expose destroy when the model can
both achieve and verify that postcondition. The current wrapper takes a spec
and clears the snapshot on a normal handler return; that alone is not evidence
of deletion. Managed cleanup must instead follow this contract:

1. In the exclusive handler, validate the reviewed action, claim, target,
   version, binding and current policy. Reject stale requests, identity reuse
   and aliases of another live resource before mutation.
2. Inspect the exact artifacts. If all are already absent, return
   `alreadyAbsent`. If present, check live consumers and prerequisites. Do not
   assume a successful preview or reverse workflow order still proves safety.
3. Remove only the bound artifacts. Check each operation, including stop and
   disable before unlinking a unit. Never cascade to dependents.
4. Verify absence. Only `removed` or `alreadyAbsent` completes destroy. Clear
   the claim and current snapshot on success, retaining a versioned receipt
   so a retry after an interrupted owner checkpoint cannot delete a successor.

### Blockers, errors and retries

```ts
type DestroyResult =
  | { outcome: "removed" }
  | { outcome: "alreadyAbsent" }
  | { outcome: "blocked"; reason: string };
```

Return `blocked` for a known unmet prerequisite, such as a live consumer or
identity mismatch. Explain how to resolve it. Throw on inspection, removal or
verification errors, including uncertain results. Identify the failed step and
any partial effects. Neither path may clear state.

Keep the claim, binding, snapshot and pending work on a blocker or failure.
Report the resource identity, action, safe reason and known consumer names in
the result and journal. Do not expose credentials, raw command output or
secret-bearing specs. On retry, check the same identity and resume from
observed state. A failed probe is never `alreadyAbsent`.

For example, **`podman secret rm` can succeed while the secret is in use**.
[Podman copies the value at container creation](https://docs.podman.io/en/latest/markdown/podman-secret-rm.1.html).
An existing container can keep working while its next recreation fails. Check
running and stopped containers, pods and installed Quadlet/systemd definitions
before removal. If inspection cannot complete, fail without removing anything.
Check the removal result and verify absence by identity.

The current `PodmanSecret` guard checks the SSH profile's Podman store and
systemd scope. It refuses deletion if a consumer's secret references cannot be
verified, for example an opaque Kubernetes manifest or dynamic Podman arguments.

```text
BLOCKED  PodmanSecret/athena/db-password  referenced by grafana.container
         Remove or update the consumer, redeploy it, then retry cleanup.
```

There is no generic `--force`. Approval authorizes the listed action, not
breaking consumers, ignoring failed commands or bypassing domain invariants.

## `forget`: end management without touching the target

Forget is a framework operation, not a special result from a model's destroy
handler. Validate the owner and version, retire the claim and current snapshot,
and record `forgotten`. Do not run remote commands or assert absence. Stop
declaring the resource first or a later apply can manage it again.

The model defines the binding and whether it supports removal. During prune
or workflow destroy the owner uses these rules:

- **External** → forget the assertion. A present-only `AptPackages` declaration
  does not own the packages. Forget leaves them installed. Uninstalling a
  package would be a separate explicit operation with dependency checks.
- **Owned** → destroy if supported, otherwise report `blocked`. Never fall
  back to forget on an error.
- **Unknown or protected** → block both actions until resolved. Do not infer
  consent from a missing handler, an omitted flag or an old snapshot.

### Standalone owner `forget`

To retain a managed database or take over cleanup after a broken destroy,
ask the workflow owner to forget one resource by kind, key and generation.
This is an immediate handoff, not a change to a future prune action. It can
remove an active entry or any pending entry, including a blocked queue head.

Use `lab workflow forget <workflow> <model> <key> --generation N --reason <text>`.

Validate the recorded claim, target, protections and version, not the live
artifact. An unreachable host must not prevent handoff. Serialize with owner
operations, checkpoint the model's `forgotten` receipt, remove the inventory
entry, advance the generation and audit the handoff. Leave other entries in
order. Never clear just the model's state behind the owner's back.

Like `terraform state rm`, this changes management, not the declaration. A
later apply tries to create the resource again if absent and may fail if it
still exists. It cannot silently reclaim a retained artifact.

## Custom methods: actions with different outcomes

Use a named operation when the intended result is neither absence nor ending
management. A PostgreSQL database can be dropped (`destroy`) or left intact
and unmanaged (`forget`). A rename preserves the database under a new name:
if needed, implement it as an explicit migration that verifies and updates
the binding, not `destroy({ renameTo })`. A handoff after rename is a separate
forget. Likewise, restoring a previous Caddy configuration is rollback, not
successful deletion of the active configuration.

Custom methods are exclusive by default. Apply the same ownership checks to
mutations as to `apply`. Use `kind: "shared"` only for concurrent reads that
do not write object state. Rendering or inspecting a resource never declares it.

## Persistent resource snapshots

`refresh` and `apply` write `resource/current` in the object's KV state:

- `desired` contains the safe spec projection, a spec digest and the evaluation
  time. It is the last request, not proof of a successful apply or an implicit
  input to another operation.
- `observation` contains observed data, convergence, observation time and the
  digest of the spec evaluated. A different digest identifies an observation
  of an older request.
- `lastApply` records success or failure, completion time and a projected
  result or sanitized error. A successful apply can have `converged: false`.

A failed apply can leave remote changes even though the snapshot records
failure. Other KV, such as Caddy render and deployment records, remains under
the model's control.

Inspect the snapshots through the Restate admin SQL interface:

```sql
SELECT service_name, service_key, value_utf8
FROM state
WHERE key = 'resource/current';
```

This lists inspected instances, not the resources owned by a workflow. Reads,
failed attempts and model-internal calls can all produce snapshots. Never use
this query to decide what a workflow may delete.

### Safe persistence and replay

Object KV is retained indefinitely. Require `snapshotSpec` to project only
safe fields. For example, [`File`](../src/resource/file/service.ts) retains a content
digest rather than the content. Use `snapshotApplyResult` for sensitive result
fields and `snapshotError` to sanitize diagnostics. Keep credentials and raw
secret-bearing content out of observations, logs and errors as well.

Use `resolveSpec` for worker-local inputs such as a repository file. Read them
inside `ctx.run` so replay sees the same result. Apply and its post-apply
refresh share the resolved spec. Standalone refresh resolves it again;
destroy and custom methods receive the declared spec. A snapshot is not a
backup of the original input.

Resolve secret references inside the activity that consumes them. Never return
plaintext from `ctx.run`: the result is journaled even if the snapshot omits
it. Use the [`Ssh` model](./remote-execution.md) for host operations. The
connection profile supplies authentication and privilege; the domain model
supplies resource paths, commands and interpretation of exit codes. Distinguish
an expected not-found result from a failed or inconclusive probe.

## Workflows and dependencies

A workflow owns ordering, fan-out, readiness checks and cross-resource data
flow. Await a prerequisite before applying its consumer. Run only independent
branches concurrently. An earlier call is not necessarily a dependency, and a
dependency does not imply permission to delete the prerequisite.

For example, [`AppGrafana`](../src/app/grafana/workflow.ts) uses the OIDC
client ID to build its configuration and applies both Podman secrets before
starting the Quadlet. Applying the same unit again to restart it acts on the
same instance. A secret may still have other consumers even after Grafana has
stopped.

Keep implementation artifacts inside their parent model. `SystemdUnit` uses
`File` to install a unit source; `CaddyConfig` uses `File` to stage a candidate
configuration. These are not additional workflow declarations. The model must
know which artifacts it manages and distinguish them from resources it merely
references.

### Refactoring with `adoptFrom`

Moving code into a helper or calling a workflow from a different parent does
not change its owner. Renaming the workflow service does. The `defineWorkflow`
option `adoptFrom` defaults to `[]` and names previous workflow services whose
claims this workflow may take over during a refactor.

For example, when splitting database management out of `AppGrafana`, use
these options on the new workflow:

```ts
const options = {
  name: "AppGrafanaDatabase",
  adoptFrom: ["AppGrafana"],
};
```

Move the database and role declarations into the new workflow. Its first
apply takes over those two claims, even if neither object needs a change.
The Quadlet and secrets stay with `AppGrafana`. A rename works the same way;
for a merge, list each source service. Check both inventories after applying
on every target, then remove `adoptFrom` from source control.

- Only direct managed `apply` calls can transfer a claim. Reads, cleanup,
  child invocations and model-internal writes cannot. Unclaimed resources
  follow normal creation and adoption rules. Unlisted owners still conflict.
- Match the same kind, key and resolved deployment target. This transfers
  management, not the remote object's identity. Preserve its binding, history
  and protections. It does not authorize replacement or confer new deletion
  rights over an external assertion.
- Transfer exclusive authority to `name` before remote mutation. Remove the
  entry from the previous owner's active or pending inventory, record it in
  the destination run and invalidate both generations. Leave untouched entries
  with their original owner, including any unrelated pending cleanup.
- Reject stale writers and cleanup requests, including those from the old
  owner. An interrupted transfer must be recoverable without two writers or
  an unclaimed interval. Block cleanup of uncertain transfers until resolved.

### Prune and workflow retirement

Only a complete, converged run can promote a new active list. Missing
declarations become pending; reappearing declarations cancel their pending
entries. An incomplete run freezes cleanup until reconciled. **Apply never
prunes.** Child workflows keep independent inventories.

Owner `status` shows the ordered pending actions and a monotonically increasing
integer `generation`. `prune({ generation })` processes that whole FIFO queue,
oldest batch first, each batch in reverse order of first dispatch. There is no
separate preview or caller-supplied list. Serialize operations per owner and
reject a missing or stale generation before doing any work. Check it once at
entry; each new run or inventory change, including each successful dequeue,
advances it for the next invocation. Still check each model's binding and
version before mutation.

Process one entry at a time. Durably remove the head only after `removed`,
`alreadyAbsent` or an approved `forget` receipt. On a blocker or execution
error, stop with that entry still first. Report completed actions, the reason,
the remaining queue and its current generation. Untouched entries are simply
pending, not a separate `deferred` state. Fix the problem and call `prune`
again with the current generation. No rollback or separate retry operation.

For example, if the Quadlet is removed but its secret still has a consumer,
`[Quadlet, Secret, Database]` becomes `[Secret, Database]`. The database was
never called. Retry starts at the secret.

Workflow destroy covers pending entries followed by active declarations in
reverse order of first dispatch. It never traverses children. Use
`lab workflow status <workflow>` before running `lab workflow prune <workflow>
--generation N` or `lab workflow destroy <workflow> --generation N --confirm <workflow>`.

### Existing protections and overrides

`preventDestroy` in a spec and `allowDestroy` on a destroy call currently
guard explicit removal, not replacement during apply. Keep those checks on
existing paths until guarded cleanup replaces them. Do not synthesize
`allowDestroy: true` or let a direct call bypass ownership checks.

Migrate from actual managed applies, not a scan of `resource/current`.
Preserve the effective old protection, including kind defaults. If the old
policy or binding is uncertain, block retirement. To retire a protected
resource, have the operator explicitly review and migrate that exact binding
and version, reconcile it under its owner, then inspect owner status again. A
routine reapply or a missing field must not lift protection. Retire the old
flags only after migration; permanent invariants such as the bootstrap
database restriction remain.

An exceptional operator mutation outside the owner must be explicit and
audited. Advance the resource version and freeze cleanup until the owner
reconciles. An override neither transfers ownership nor grants deletion rights.

## Domain examples

### Systemd and Quadlet

[`SystemdUnit`](../src/resource/systemd/unit.ts) handles raw units and Quadlet
sources. A key can be a unit name or an absolute source path. A named raw
unit maps to `/etc/systemd/system`; a named Quadlet maps to
`/etc/containers/systemd`. The generated service name may differ from the
source: `ingress.network` becomes `ingress-network.service`. Use the model's
mapping and any `serviceUnit` override rather than guessing from the suffix.
Quadlet enablement also depends on the source's `WantedBy` targets.

### PostgreSQL and Podman secrets

`PostgresRole` manages a cluster role and its password. `PostgresDatabase`
manages a logical database owned by one login role. When changing owners it
reassigns objects owned by the previous owner in that database before changing
the database owner. It does not rewrite unrelated ownership or ACLs. Dropping
a role does not implicitly drop its objects. The bootstrap `postgres` database
cannot be destroyed through the model.

[`AppPostgres`](../src/app/postgres/workflow.ts) waits for the container's
readiness gate before adopting the bootstrap role and database. Container
environment variables initialize an empty cluster; the role model converges
live passwords. A `PodmanSecret` may use the same credential reference, but
neither model owns the other or the credential in the vault. Applying the
secret replaces its Podman value; [only newly created containers pick it
up](https://docs.podman.io/en/latest/markdown/podman-secret-create.1.html).
Refresh checks existence, not password equality.

### Valkey

[`AppValkey`](../src/app/valkey/workflow.ts) prepares persistent storage and
the private network, starts the container, converges the default ACL user and
checks readiness. `ValkeyUser` manages one ACL user. The model authenticates
over the container-local Unix socket, compares password hashes and persists
ACL changes with `ACL SAVE`. The administrative `default` user cannot be
destroyed through the model.

The data-directory unit bootstraps `/srv/persistent/valkey/data/users.acl`
only when missing. Rotating the administrative credential requires coordinating
the vault value, the bootstrap ACL and the running container's health check.
Deleting that file also discards other persisted ACL entries; the bootstrap
creates only the default user.

Allocate database 0 to administration and 1–15 to consumers. Wire the selected
index into each application. This convention separates keyspaces, not access:
Valkey cannot restrict `SELECT` to one index per user. A shared password plus
different database numbers would couple credential rotation and permit access
to other consumers' data. Use separate ACL users and appropriate permissions.

## Definition of done for a new model

- Document the identity, target, managed properties, artifacts and lifecycle.
  Explain why an existing kind cannot express the contract.
- Validate specs and method arguments before remote work. Keep observation,
  convergence and one-time actions distinguishable in typed results.
- Define safe snapshot projections and actionable errors. Document what can
  be removed and how to distinguish absence, drift and inspection failure.
- Test pure state and command construction, then the model against a fake
  transport or context. Cover no-op, in-place change and failure paths. For
  replacement, cover refusal before mutation, consent, and failures during
  both removal and creation.
  For cleanup, cover stale identity, consumers, failed probes, partial
  removal, already absent, retry after reassignment and non-mutating forget.
- Register the model, exercise it through a real workflow on a suitable target
  and keep the documented contract consistent with the observable behavior.

## Design references

- **Terraform**: [resource identity](https://developer.hashicorp.com/terraform/plugin/framework/resources/identity)
  separates a remote object from its configuration address.
  [`terraform state rm`](https://developer.hashicorp.com/terraform/cli/commands/state/rm)
  relinquishes management without deletion. [Moved blocks](https://developer.hashicorp.com/terraform/language/modules/develop/refactoring)
  inspire declaring a migration alongside the refactor; `adoptFrom` changes
  the workflow owner, not the resource address.
- **Kubernetes**: [spec and status](https://kubernetes.io/docs/concepts/overview/working-with-objects/),
  [names and UIDs](https://kubernetes.io/docs/concepts/overview/working-with-objects/names/)
  and [finalizers](https://kubernetes.io/docs/concepts/overview/working-with-objects/finalizers/)
  distinguish intent from observation, name from incarnation, and a deletion
  request from completed cleanup. We do not require a continuous controller.
- **Google API Improvement Proposals**: [AIP-121](https://google.aip.dev/121)
  starts with resources and relationships, [AIP-128](https://google.aip.dev/128)
  covers declarative reconciliation, and [AIP-135](https://google.aip.dev/135)
  describes deletion by identity, preconditions and missing resources.
