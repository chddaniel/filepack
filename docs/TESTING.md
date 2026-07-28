# Filepack testing strategy

> Status: approved in D-015. M1 runner-neutral suites and M2 record-adapter
> coverage are implemented through D-026; later integration layers remain
> milestone work.

Every critical invariant needs fresh evidence:

- Unit tests: route validation, IDs, errors, authorization, and state transitions.
- Web handler tests: real `Request`/`Response`, auth, serialization, HTTP errors.
- Shared ObjectStorage and FileRecordStore contract cases exported from
  `@filepack/core/testing` for every adapter and test runner.
- Local/memory integration: handler-proxied upload/download, capability
  redemption, verification, deletion, expiry, cleanup lease recovery, and
  reconciliation traversal.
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

M2 runs every record-store contract against memory and PGlite. A separate
PostgreSQL CI job uses independent driver connections to prove row-lock and
`SKIP LOCKED` behavior for lifecycle and cleanup workers. Local runs enable it
with `FILEPACK_POSTGRES_URL`.
