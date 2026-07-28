# ADR 0008 — File records use core IDs and semantic atomic store operations

- Status: accepted; operation list amended by ADRs 0017, 0019, and 0022
- Date: 2026-07-28
- Decision register: D-008

## Context

Filepack needs one durable lifecycle across memory and host-owned production
databases. Generic CRUD would force core to coordinate status changes and
transactions differently per adapter, creating completion and deletion races.
Filepack must not own a host database schema just to enforce these invariants.

## Decision

Core generates cryptographically random opaque record and attempt IDs.
`FileRecordStore` exposes only semantic atomic operations: `createPending`,
`completeAttempt`, `terminateAttempt`, `getReadyFile`,
`listReadyFilesByOwner`, `markReadyFileDeleted`, and `claimExpiredAttempts`.
Adapters guarantee each operation's transition atomically; core receives no
generic transaction callback or arbitrary status patch method.

Listing returns only ready records for their derived owner, using opaque keyset
pagination. Deletion marks a ready record deleted before storage cleanup; a
failed physical delete is reconciled later and never restores access.

## Consequences

- Memory and production adapters share one contract-test suite.
- Duplicate completion returns same ready file rather than creating another.
- Terminal attempts cannot be revived; a retry after terminal state creates a
  new plan and record.
- Cleanup workers need claim semantics to avoid duplicate work.
- Host applications retain database and migration ownership; first production
  adapter selection remains separate.

## Alternatives rejected

- Generic CRUD plus optional transactions: pushes core invariants into every
  adapter and makes race behavior inconsistent.
- Filepack-owned database/schema: conflicts with host-owned persistence.
