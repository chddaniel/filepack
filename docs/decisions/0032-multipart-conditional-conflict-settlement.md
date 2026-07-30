# ADR 0032 — Multipart conditional conflicts have distinct outcomes

- Status: accepted; MinIO and R2 evidence passed, AWS proof deferred by ADR 0033
- Date: 2026-07-29
- Decision register: D-032
- Amends: D-007, D-011, D-015, D-027, D-028, and D-031

## Context

S3-compatible conditional multipart completion can fail with either `409
ConditionalRequestConflict` or `412 PreconditionFailed`. These responses do not
have the same lifecycle meaning.

A `409` reports a concurrent conditional request. The adapter cannot prove that
this attempt published an object. Returning success can make core inspect an
absent key, return retryable `OBJECT_NOT_READY`, and repeat the same completion
without convergence.

A `412` reports that the create-only condition found an existing object. Core
can inspect that object, but the losing multipart session can still hold parts
and transfer authority.

## Decision

The S3-compatible adapter reports `409 ConditionalRequestConflict` as
non-retryable `UPLOAD_ATTEMPT_FAILED`. It does not return success and does not
abort the session itself.

Only the explicit provider error name or code has this meaning. An unrelated
HTTP `409` remains `STORAGE_UNAVAILABLE` and does not terminate the attempt.

Core treats this adapter error as a terminal lifecycle signal. It atomically
terminates the active attempt as failed. It then uses the existing D-028 cleanup
target to abort the attached multipart session and seal the object key. If this
cleanup succeeds, the current completion call returns non-retryable
`UPLOAD_ATTEMPT_FAILED`. If cleanup fails, the current call returns the storage
failure, but the attempt stays failed. A later completion call retries cleanup
without calling provider completion again, then returns
`UPLOAD_ATTEMPT_FAILED`. Status returns `failed`. The caller must create a new
upload plan.

The adapter treats `412 PreconditionFailed` as an existing-key outcome. Before
it returns success for core inspection, it aborts the losing multipart session.
It never overwrites or deletes the existing object. If abort fails, completion
returns the storage failure. A later completion retry repeats the conditional
completion and abort settlement before core inspection.

Core inspection remains authoritative after `412`. Exact size and MIME facts
can complete the record. A mismatch terminates the attempt through the existing
verification-failure path. If inspection definitively finds no object after any
server-driven multipart completion success, core also fails and settles the
attempt. No client publication remains in flight, so `OBJECT_NOT_READY` cannot
make this state recoverable.

## Consequences

- A final provider `409` cannot loop through `OBJECT_NOT_READY`.
- A final provider `412` preserves create-only behavior and removes the losing
  session before readiness can be recorded.
- A missing object after server-driven multipart completion fails durably.
- Cleanup failures remain retryable, but they cannot revive a terminal `409`
  attempt.
- Fast HTTP fixture and core tests prove the control flow. MinIO and
  credentialed Cloudflare R2 tests passed. ADR 0033 moves real AWS proof to the
  M7 release gate.
