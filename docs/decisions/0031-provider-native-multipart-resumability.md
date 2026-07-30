# ADR 0031 — v0 uses provider-native multipart resumability

- Status: accepted; amended by ADRs 0032 and 0033
- Date: 2026-07-29
- Decision register: D-031
- Amends: D-001, D-004, D-007, D-010, D-011, D-015, D-016, D-019, D-020,
  D-022, D-026, D-027, D-028, and D-029

## Context

Large single-request uploads restart from byte zero after a network failure.
AWS S3 and Cloudflare R2 support S3-compatible multipart uploads. Parts can be
uploaded and retried independently. The browser can recreate part bodies with
`Blob.slice()`.

The tus protocol supplies byte-offset resumability, but its normal data path
would send bytes through Filepack or require a separate tus service. That does
not match Filepack's direct-to-storage production boundary.

Multipart transfer changes trusted lifecycle, persistence, storage, handler,
cleanup, and client contracts. The M5A contract was approved before these
server-side changes were implemented.

## Decision

Add direct S3-compatible multipart upload to v0. Keep single-request upload for
files below a server policy threshold and for compatible adapters. Local
development uses handler-mediated parts with the same public client flow.

Resumption occurs at completed-part boundaries. After a reload, the caller
must provide the original `File` or `Blob` again. Filepack restores the durable
attempt and completed-part receipts, then uploads only missing parts. Filepack
does not persist browser file bytes or run a background upload service.

The server owns multipart creation, part-target preparation, receipt recording,
final completion, abort, expiry, verification, and cleanup. The browser never
receives a capability that can complete or abort a provider multipart session.
Provider session identifiers and object keys remain trusted data and never
enter public browser responses.

Part targets are short-lived and bind one attempt, object key, part number, and
provider session. Part receipts are durable and idempotent. Final readiness
still requires provider completion, object inspection, exact size and MIME
comparison, and an atomic record transition.

Abort, expiry, failed verification, and deletion must settle late transfer
authority. They abort incomplete provider sessions and preserve D-028 terminal
marker behavior for any final object. Provider lifecycle rules remain a backup
for sessions that a process creates but cannot durably attach after a crash.

Production completion must preserve create-only publication. ADR 0033 closes
M5A with the passed MinIO S3-compatible suite and credentialed Cloudflare R2
conditional-completion proof. Real AWS proof remains required before release
can claim credentialed AWS multipart verification. A provider failure stops
release for approval of another publication design. It must not silently weaken
the create-only invariant.

ADR 0032 defines distinct settlement for conditional completion failures. A
final provider `409` fails the attempt. A `412` preserves the existing object
and aborts the losing multipart session before core inspection.

Do not implement tus in v0. Do not add arbitrary byte-offset `PATCH`, browser
file persistence, service-worker uploads, or cross-device resume.

## Consequences

- M5 splits into an M5A server foundation and an M5B browser client.
- Core, record adapters, storage adapters, migrations, the Web handler, shared
  contract suites, and provider integration tests change in M5A.
- The browser client owns pause, resume, retry, bounded part concurrency, and
  progress in M5B.
- S3/R2 CORS must expose each uploaded part's `ETag` response header.
- Incomplete provider parts can incur storage cost until completion or abort.
  Hosts must configure provider lifecycle cleanup as a safety net.
- Resume proves part identity through provider receipts and final object facts.
  Full-file content hashing is not part of this decision.
