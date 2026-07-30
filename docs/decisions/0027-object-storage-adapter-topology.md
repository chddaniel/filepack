# ADR 0027 — M3 uses explicit local, S3, and R2 adapter factories

- Status: accepted; behavior amended by ADRs 0028, 0031, and 0033
- Date: 2026-07-28
- Decision register: D-027
- Implements: D-004, D-007, D-013, D-015, and D-016

## Context

M3 needs usable development and production object storage without changing the
purpose-level `ObjectStorage` contract. Local disk has no presigned protocol.
AWS S3 and Cloudflare R2 share S3-compatible signing behavior but need different
configuration ergonomics. Provider setup, temporary capability topology, and
filesystem persistence are public choices that are costly to reverse.

## Decision

Publish `@filepack/storage-local` with
`localAdapter({ directory: string })`. The required directory is absolute.
Completed object bytes and MIME metadata persist in atomic local object files.
Opaque upload and download capabilities are expiring and process-local. This
adapter is development-only and supports one application process.

Publish `@filepack/storage-s3` with
`s3Adapter({ client: S3Client, bucket: string })`. The host-configured client
owns credentials, region, endpoint, and request behavior. Filepack uses a
signing client derived from that configuration with optional request checksums
disabled because v0 browser uploads have no planned checksum.

The same package exports
`r2Adapter({ accountId, bucket, credentials })`. It constructs an `S3Client`
with Cloudflare's default-jurisdiction account endpoint and region `auto`, then
delegates to the same S3-compatible implementation. EU and FedRAMP buckets use
`s3Adapter` with a host-configured jurisdiction endpoint. R2 has no separate
storage behavior.

Direct PUT targets sign `Content-Type`, `If-None-Match: *`, one object key, and
expiry. Direct GET targets sign attachment response disposition. Local targets
bind opaque capabilities to one object, MIME type where applicable, and
expiry. Neither package creates buckets, configures CORS, lists objects, or
exposes arbitrary reads.

Shared contracts run in both packages. A dedicated pinned MinIO job proves
real SigV4 PUT/GET/HEAD/delete behavior, MIME binding, create-only `412`, and
attachment disposition separately from fast fixture tests.

## Consequences

- Local completed objects survive restart, but pending capabilities do not.
- Local multi-process capability sharing requires a future explicit design.
- AWS S3, R2, MinIO, and compatible services share one implementation.
- Presigned targets remain short-lived bearer capabilities; provider secret
  keys and authorization headers never enter target output.
- Hosts retain bucket policy, credentials, CORS, endpoint, and service
  availability ownership.

## Alternatives rejected

- A default local directory: causes surprising filesystem writes.
- Persistent local capabilities: adds a multi-process registry outside M3.
- Separate R2 behavior: duplicates S3-compatible signing and error handling.
- Mock-only provider evidence: cannot prove SigV4 or conditional write behavior.

## Amendment

D-028 adds trusted zero-byte terminal markers and settlement-aware cleanup.
It does not change the adapter factories or shared S3-compatible topology
chosen here.

D-031 adds multipart behavior to both factories and keeps the shared
S3-compatible topology. D-033 closes M5A with MinIO and real R2 evidence while
moving credentialed AWS multipart verification to the M7 release gate.
