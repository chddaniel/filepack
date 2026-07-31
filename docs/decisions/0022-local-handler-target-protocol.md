# ADR 0022 — Local handler targets use fixed paths and active-transfer lookup

- Status: accepted; amended by ADRs 0028 and 0031
- Date: 2026-07-28
- Decision register: D-022
- Amends: D-004, D-008, D-018, D-020, and D-021

## Context

Instance base-path context made same-origin target construction possible, but
the upload/download path templates and upload capability header were still
undefined. The local upload handler also needed to reject terminal attempts
without using owner authentication because the target capability is its
authority.

## Decision

Handler-mode targets use:

```text
PUT {basePath}/uploads/{attemptId}/content
GET {basePath}/downloads/v1.{encodeURIComponent(capability)}
```

Local upload capability is sent in `x-filepack-upload-capability`. Add
`getActiveAttemptForTransfer({ attemptId })` to `FileRecordStore`. It returns an
active attempt or `null` and is available only to trusted handler code after a
capability-bearing request arrives.

The handler rejects absent, expired, and terminal attempts identically and
requires request content type to match the attempt. `writeObject` independently
validates the capability's object binding and expiry. A race after the active
lookup may create an orphan, but completion cannot revive a terminal attempt
and durable cleanup removes the object.

Download capabilities appear in the URL because the approved public download
target has no request headers. They remain short-lived bearer secrets. The
`v1.` prefix prevents dot-segment normalization. The encoded remainder is one
wire segment and decodes once to unrestricted opaque capability data.

## Consequences

- M1 can serialize handler-mode targets without placeholder paths.
- M2 record adapters must prove active-only transfer lookup.
- M4 handler tests must cover exact routing, header handling, terminal races,
  and indistinguishable unavailable results.
- Upload capabilities avoid routine URL logging; download capabilities cannot
  avoid URLs under the approved target shape.

## Alternatives rejected

- Choose paths during M4: leaves M1 direct-operation results incomplete.
- Put upload capability in the URL: increases routine logging exposure despite
  XHR supporting required headers.
- Reuse owner-scoped completion lookup: local transfer has capability authority,
  not an authenticated actor.
- Allow storage capability alone to ignore terminal state: contradicts the
  approved local handler validation contract.
