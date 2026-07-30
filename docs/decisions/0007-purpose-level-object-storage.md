# ADR 0007 — Object storage uses a purpose-level Web-standard contract

- Status: accepted; operation list amended by ADRs 0018 and 0031
- Date: 2026-07-28
- Decision register: D-007

## Context

Filepack needs one client upload shape for direct S3/R2 PUT and local handler
PUT. Raw S3 commands would leak provider terms into core. A separate transport
package would add an unproven boundary before v0 has more than these two modes.

## Decision

`ObjectStorage` has five required purpose-level operations:
`prepareUpload`, `writeObject`, `inspectObject`, `prepareDownload`, and
idempotent `deleteObject`.

`prepareUpload` returns an internal direct or handler-proxy target. Filepack
serializes either to the same browser target shape. `writeObject` takes a Web
`ReadableStream<Uint8Array>` and serves local handler-proxied uploads; no core
or adapter contract uses Node stream types.

Object listing, record ownership, lifecycle transitions, and pagination remain
outside this contract in `FileRecordStore`.

## Consequences

- S3/R2 can issue create-only signed PUTs; local development can stream bytes
  through the handler without pretending to presign disk writes.
- Verification reads provider-observed metadata through `inspectObject`.
- Every adapter implements one small complete contract, even when `writeObject`
  is rarely used by production direct-upload flow.
- Multipart, resumability, arbitrary object reads, and provider escape hatches
  remain future work.

ADR 0031 adds purpose-level multipart operations. It does not permit provider
commands or provider session identifiers to leak into browser contracts.

## Alternatives rejected

- Raw S3 command facade: provider leakage and poor local portability.
- Separate upload-transport abstraction: package and lifecycle complexity
  before multiple proven transports exist.
