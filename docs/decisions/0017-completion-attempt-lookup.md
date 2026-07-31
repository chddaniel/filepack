# ADR 0017 — Completion uses an owner-scoped attempt lookup

- Status: accepted
- Date: 2026-07-28
- Decision register: D-017
- Amends: D-008

## Context

Completion receives only an attempt ID. Before a record may become ready, core
must inspect storage using the attempt's generated object key and compare the
observed object with trusted expected facts. The browser does not resend those
facts. D-008's original operation list had no semantic way to retrieve them.

## Decision

Add `getAttemptForCompletion` to `FileRecordStore`. It is owner-scoped and
returns one lifecycle result:

- an active attempt with the generated object key and expected object facts;
- a completed attempt with the same ready record;
- a failed, aborted, or expired terminal result; or
- no result for an unknown attempt or owner.

Core uses an active result to inspect storage, then calls `completeAttempt` with
verified facts. `completeAttempt` remains the atomic transition and returns the
same ready record when completion already won a race. Abort, expiry, and
concurrent completion cannot be revived by the earlier read.

The operation is a semantic lifecycle lookup. It does not add generic attempt
CRUD or let clients provide an object key, owner, or expected object facts.

## Consequences

- Completion can verify storage without trusting browser metadata.
- Repeated completion can return the original ready record without another
  upload.
- Record adapters must test owner isolation and read-to-transition races.

## Alternatives rejected

- Client resubmits object facts: violates the trusted-server boundary.
- Derive every fact from the attempt ID: cannot recover route metadata, expected
  size, content type, expiry, or owner safely.
- Generic `getAttempt`: exposes more persistence behavior than core needs.
- Verification callback inside the store: couples persistence to object storage
  and makes transaction behavior provider-dependent.
