# ADR 0019 — Cleanup uses durable leases and reconciliation uses maintenance traversal

- Status: accepted; amended by ADRs 0028 and 0031
- Date: 2026-07-28
- Decision register: D-019
- Amends: D-008 and D-011

## Context

Deleting a record before its object protects access, but a worker may crash or
storage deletion may fail afterward. Failed, aborted, and expired attempts can
also leave objects. The original store contract could claim expired attempts
but could not durably reclaim all pending deletion work. It also had no trusted
way to inspect ready records across owners for missing-object reconciliation.

## Decision

`terminateAttempt`, `claimExpiredAttempts`, and `markReadyFileDeleted`
atomically enqueue object-cleanup work whenever an object may exist.

Add `claimObjectCleanup` and `completeObjectCleanup` to `FileRecordStore`.
Claims use exclusive expiring leases. A worker calls idempotent
`ObjectStorage.deleteObject`, then acknowledges the matching live claim.
Unacknowledged work becomes claimable after lease expiry.

Add `listReadyFilesForReconciliation`, an opaque-cursor traversal available
only to trusted maintenance code. It does not alter owner-scoped application
listing and is never exposed through handler or client APIs.

## Consequences

- Cleanup survives process crashes and temporary storage failures.
- Multiple workers cannot hold the same live cleanup claim.
- Reconciliation can detect ready records whose objects are absent.
- Record adapters need atomic enqueue, lease, acknowledgment, and traversal
  contract tests.
- Cleanup cadence, retention duration, and operator UI remain implementation
  decisions.

## Alternatives rejected

- Retry only inside the request: loses work after a process crash.
- Scan provider object listings: conflicts with the purpose-level storage
  contract and cannot reliably establish record ownership.
- Broad ready-file listing through application APIs: violates owner-scoped
  listing policy.
