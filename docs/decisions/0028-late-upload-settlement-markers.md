# ADR 0028 — Terminal object markers settle late upload authority

- Status: accepted; multipart settlement amended by ADR 0031
- Date: 2026-07-29
- Decision register: D-028
- Amends: D-003, D-004, D-007, D-011, D-019, D-020, D-026, and D-027

## Context

A create-only upload target can remain valid after an attempt is aborted,
expired, or deleted. Deleting the object immediately makes the key absent. A
delayed or replayed `If-None-Match: *` PUT can then create bytes at a terminal
key. An upload already in flight can race the deletion in the same way.

Durable deletion leases recover crashes, but deletion alone cannot revoke
provider-issued upload authority. Cleanup therefore needs a settlement phase
that keeps the key occupied until every issued target is safely beyond expiry.

## Decision

Add trusted `ObjectStorage.sealObject({ objectKey })`. Sealing atomically
replaces or creates a zero-byte terminal marker at the exact key. Termination,
expiry, and file deletion seal immediately. A create-only PUT that linearizes
after the seal fails; one that linearizes first is overwritten by the seal.

Each upload attempt persists `deleteAfter`, derived from its target expiry plus
`cleanupSettlementSeconds`. Core defaults the settlement window to 604800
seconds. Cleanup jobs copy that timestamp and persist `sealedAt`.

The first cleanup claim seals idempotently. Before `deleteAfter`, the worker
uses generation-bound `FileRecordStore.deferObjectCleanup` to record the
settled marker and release the lease. Settled jobs cannot be reclaimed early.
At or after `deleteAfter`, cleanup deletes the marker and acknowledges the live
claim. If settlement has already passed, one claim seals first and may delete
immediately afterward.

Local storage publishes a trusted marker with atomic filesystem replacement
while preserving no-follow and file-identity checks. S3-compatible storage
uses a trusted `PutObject` with an empty body at the exact key. Browser upload
targets remain create-only and never gain overwrite permission.

Drizzle adds `delete_after` to upload attempts and cleanup jobs plus
`sealed_at` to cleanup jobs. Hosts apply the exported additive D-028 migration;
existing rows use the seven-day default during backfill.

`markReadyFileDeleted` returns the deleted record and its persisted cleanup
target. This lets core use the original `deleteAfter` after a restart or a
configuration change. Repeated deletion restores missing durable cleanup work.

## Consequences

- Terminal API retries re-run idempotent sealing after partial failure.
- Seal, defer, delete, and acknowledgment failures remain recoverable through
  generation-bound cleanup leases.
- A terminal key intentionally remains occupied by a marker until settlement.
- Storage usage includes small markers for the configured settlement window.
- Shrinking upload TTL does not remove the need for a settlement window for
  in-flight requests and clock or provider propagation variance.

## Alternatives rejected

- Immediate deletion: reopens the key to still-valid create-only targets.
- Revoking signed URLs: AWS S3 and R2 do not provide generic per-URL revocation.
- Random replacement keys: does not occupy the authority-bound original key.
- Keeping original bytes until expiry: preserves sensitive deleted content.
