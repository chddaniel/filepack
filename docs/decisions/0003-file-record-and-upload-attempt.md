# ADR 0003 — Separate durable file records from temporary upload attempts

- Status: accepted; amended by ADRs 0030 and 0031
- Date: 2026-07-28
- Decision register: D-003

## Context

Direct browser-to-storage upload is asynchronous and Filepack cannot reliably
observe byte progress. A stable file identity, temporary upload authority,
completion retries, cancellation, expiry, and cleanup have different
lifetimes. Combining them in one status record would make server state claim
facts it cannot know and blur retry semantics.

## Decision

Every upload plan creates one `FileRecord` in `pending` and one associated
`UploadAttempt` in `active`.

`FileRecord` states:

```text
pending -> ready -> deleted
pending -> failed | aborted | expired
```

`UploadAttempt` states:

```text
active -> completed | failed | aborted | expired
```

Completion verifies the active attempt's object and atomically changes the
attempt to `completed` and record to `ready`. The record adopts the verified
object key only then. `uploading` remains client-only presentation state.

Retries of byte transfer or completion use the same active attempt while its
target is valid. A terminal attempt requires a fresh upload plan and a new
record. Non-ready records are not file-management resources and cannot be
attached to Chatpack.

## Consequences

- Storage and record contracts must support atomic completion across attempt
  and record state, or clearly documented equivalent concurrency control.
- Expired, aborted, and failed attempt objects need reconciliation and bounded
  retention.
- Completion is naturally idempotent after readiness: repeat calls return the
  same ready record rather than create another file.
- Client progress does not contaminate server persistence.
- Temporary target keys belong to attempts; FileRecord adopts a key only after
  verification.

## Alternatives rejected

- One record with `uploading`: server cannot know browser upload progress and
  target history/retry state becomes ambiguous.
- Create record only after completion: moves identity and cleanup complexity
  into an attempt object without reducing it.
