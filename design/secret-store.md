# Secret store design

This document describes the target design, not the current implementation.

## Origin, provenance, and lifecycle

These are independent decisions. A workflow writing a secret does not, by
itself, give the workflow permission to rotate or delete it.

| Credential | Provisioning | Provenance | Lifecycle |
| --- | --- | --- | --- |
| Operator-supplied input | An operator or external system writes the value. Models read it. | Not required for ordinary inputs. | External. |
| Workflow-generated input, such as a Postgres password | Generate and store only if the destination is absent; otherwise reuse the stored value. | Not required for ordinary inputs. | Retained by default. Rotate or delete explicitly. |
| Provider-issued output, such as a Zitadel OIDC client secret | The producer model stores the value issued by the provider. | Record the issuer and the resource incarnation so a stable reference cannot silently reuse a previous incarnation's credential. | Retained by default. Rotate or delete explicitly. |

If a workflow needs to manage a secret's lifecycle, declare an owned resource
and use the existing model ownership and retirement rules. Its lifecycle owner
is the stable workflow identity, not an individual run ID. Its ownership
binding is separate from issuer provenance. Neither a successful write nor
matching provenance is consent to prune a credential.

## Runtime and provider boundaries

- **Secret store:** Use a plain TypeScript interface for storage operations:
  resolve a value, inspect a record without returning the value, and create a
  record without overwriting an existing one. A write can include optional
  non-secret metadata. The provider persists the value and metadata together
  in one record. It does not interpret metadata as ownership or implement
  `matchesBinding`. A store that cannot preserve metadata must reject a write
  that depends on it, not silently drop it.
- **Provider adapter:** Translate logical references and metadata to native
  records and fields. In 1Password, keep the credential in `password` and
  store provenance in explicitly named custom fields, not `username` or the
  item title. Inspection must distinguish an absent record from an ambiguous
  reference or a provider failure. If the backend cannot guarantee atomic
  create-if-absent by logical name across writers, do not claim that it can:
  serialize writes for that destination where possible and fail on ambiguity
  rather than choosing one of multiple items.
- **Producer model:** Define and check the meaning of provenance. An existing
  provider-issued secret is reusable only when its provenance matches the
  current issuer and resource incarnation. A match does not prove that the
  issuer still accepts the value, for example after an out-of-band rotation.
- **Restate integration:** Keep `ModelContext`, `ctx.run`, and activity helpers
  such as `withSecret` outside the provider interface. Resolve, generate,
  publish, or consume plaintext inside activities. Only references, non-secret
  results, and sanitized errors can leave an activity; plaintext never enters
  Restate inputs, journal, state, logs, or errors.

Start with the plain interface and ordinary helper functions. Do not add
`defineSecretStore` unless multiple implementations reveal shared behavior that
needs it. Use `secretRef` or `…SecretRef` for read inputs and
`…SecretDestination` for write targets; both use the same logical reference
format.

## Retries and recovery

For a generated input, retries read and reuse the existing record if a write
succeeded but its activity result was lost. They do not regenerate or replace
that value. For provider-issued outputs, issuer creation and vault publication
are separate effects, not a transaction. A retry can recognize a completed
publication by inspecting the stored provenance. If the resource exists but
its credential is missing or the provenance is wrong, stop before downstream
consumers run. Restore a known-good credential explicitly, or deliberately
rotate and update consumers if it cannot be recovered. Never rotate or
recreate a live resource just to make a retry succeed.

See [Zitadel OIDC client secret publication](zitadel.md#oidc-client-secret-publication)
for the Jellyfin cutover and recovery procedure.
