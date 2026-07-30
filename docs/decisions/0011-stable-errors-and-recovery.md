# ADR 0011 — Stable errors, semantic idempotency, and recovery contracts

- Status: accepted; amended by ADR 0031
- Date: 2026-07-28
- Decision register: D-011

## Decision

Expected failures use stable `FilepackError` codes, safe messages, retryability,
and server-only causes. Completion returns the same ready record after success;
abort and delete are idempotent. `412` after PUT triggers completion verification
rather than another write. Temporary object visibility remains retryable only
while an attempt is active.

Deletion revokes record access before physical object deletion. An expiry reaper
claims stale attempts atomically; reconciliation handles orphan objects, failed
deletions, and ready records missing objects.

## Consequences

- Clients can make retry decisions without provider-specific parsing.
- Cleanup is an explicit operational contract, not best effort.
- Error codes and HTTP mapping require dedicated API-reference tests later.

## Alternatives rejected

- Provider error passthrough: leaks unstable storage behavior into clients.
- Best-effort cleanup: leaves correctness and access failures unbounded.
