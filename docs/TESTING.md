# Filepack testing strategy

> Status: approved in D-015. M1 runner-neutral suites, M2 record-adapter
> coverage, M3 storage coverage, and M4 handler coverage are implemented
> through D-029.

Every critical invariant needs fresh evidence:

- Unit tests: route validation, IDs, errors, authorization, and state transitions.
- Web handler tests: real `Request`/`Response`, auth, serialization, HTTP errors.
- Shared ObjectStorage and FileRecordStore contract cases exported from
  `@filepack/core/testing` for every adapter and test runner.
- Local/memory integration: handler-proxied upload/download, capability
  redemption, verification, deletion, expiry, cleanup lease recovery, and
  reconciliation traversal.
- Settlement recovery: late capability replay, terminal marker replacement,
  delayed-stream publication races, seal/defer/delete failure recovery, and
  generation-bound cleanup deferral.
- Local transfer security: exact paths/header, active-only lookup, capability
  binding, content-type match, terminal rejection, and abort/expiry races.
- Browser client: XHR progress, abort, completion retry, `412`, concurrency,
  partial failure.
- S3-compatible integration: real endpoint/service, signed PUT, create-only
  condition, CORS assumptions, verification, and attachment downloads.
- Type tests: route-name/input inference and no runtime server import in browser client.
- Strict route-type tests: route-specific authorization input remains narrow
  while `typeof routes` satisfies `FilepackRouter` without callback bivariance.
- Chatpack helper integration: ready-only attachments, dual authorization, unavailable state, no cascade.
- Package/export tests and docs/example typecheck smoke tests.

Default CI stays fast and self-contained. Real S3-compatible tests run in an
isolated integration job and are never represented as mocked unit evidence.

M3 runs the handler storage contract against local disk and the direct contract
against a fast HTTP fixture. A separate pinned MinIO CI job executes real
SigV4 PUT/GET/HEAD/delete requests, MIME-signature rejection, create-only
`412`, trusted marker sealing, metadata inspection, and attachment disposition.
Local runs enable it
with `FILEPACK_S3_INTEGRATION=1` plus the documented endpoint credentials.

M2 runs every record-store contract against memory and PGlite. A separate
PostgreSQL CI job uses independent driver connections to prove row-lock and
`SKIP LOCKED` behavior for lifecycle and cleanup workers. Local runs enable it
with `FILEPACK_POSTGRES_URL`. PGlite also applies the additive D-028 migration
to an M2-shaped schema and verifies linked and orphan cleanup backfills.

M4 runs real `Request` and `Response` tests for strict routing, auth count,
safe serialization, streamed JSON limits, local capability transfer, base-path
isolation, retry semantics, and download headers. A package integration test
uses concrete local storage and memory record adapters for upload,
verification, download, and deletion.
