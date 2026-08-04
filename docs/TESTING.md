# Filepack testing strategy

> Status: approved in D-015. M1 runner-neutral suites, M2 record-adapter
> coverage, M3 storage coverage, M4 handler coverage, M5A multipart server
> coverage, and M5B browser coverage are implemented through D-034. M7A adds
> real-browser MinIO CORS, maintenance, and packed-consumer release evidence.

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
- Multipart lifecycle: threshold selection, geometry limits, safe status,
  bounded part batches, receipt conflict/idempotency, ordered completion,
  abort/expiry cleanup, and completion races.
- Multipart adapter recovery: shared capability suite, local restart, durable
  record resume, session CAS races, exact-object crash completion, unrelated
  object preservation, strict abort I/O failure, late part-target rejection,
  and abort retry.
- Local transfer security: exact paths/header, active-only lookup, capability
  binding, content-type match, terminal rejection, and abort/expiry races.
- Browser client: XHR progress, header isolation, `412`, pause/resume, late
  events, confirmed abort, abort failure, exact part slicing, `ETag`, bounded
  file/part concurrency, task-global part limits, prompt control cancellation,
  same-origin base-path validation, partial failure, and reload recovery.
- S3-compatible integration: real endpoint/service, signed PUT, create-only
  condition, CORS assumptions, verification, attachment downloads, and signed
  inline disposition.
- Type tests: route-name/input inference and no runtime server import in browser client.
- Strict route-type tests: route-specific authorization input remains narrow
  while `typeof routes` satisfies `FilepackRouter` without callback bivariance.
- Chatpack integration tests belong to external `chatpack/file`.
- Package/export tests and docs/example typecheck smoke tests.

Default CI stays fast and self-contained. Real S3-compatible tests run in an
isolated integration job and are never represented as mocked unit evidence.

M3 runs the handler storage contract against local disk and the direct contract
against a fast HTTP fixture. A separate pinned MinIO CI job executes real
SigV4 PUT/GET/HEAD/delete requests, MIME-signature rejection, create-only
`412`, trusted marker sealing, metadata inspection, and attachment disposition.
Local runs enable it
with `FILEPACK_S3_INTEGRATION=1` plus the documented endpoint credentials.

M5A adds multipart execution to the fast fixture and MinIO suite. On
2026-07-30, all eight MinIO integration cases passed and the credentialed R2
proof passed conditional final publication plus existing-key non-overwrite.
The AWS proof ran but could not start because the configured bucket did not
exist. ADR 0033 moves that credentialed AWS proof to the M7 release gate. It is
unexecuted provider behavior, not passed coverage.

The fast HTTP fixture distinguishes `409 ConditionalRequestConflict` from `412
PreconditionFailed`. It proves terminal `409` signaling, existing-object
preservation, required `412` session abort, and abort-failure propagation. A
core regression proves that an absent object after `409` cannot loop through
`OBJECT_NOT_READY`; the attempt stays failed. Core also proves that a successful
multipart completion with no inspected object fails durably, and that a cleanup
failure retries settlement without repeating provider completion. These tests
do not replace credentialed provider evidence.

M2 runs every record-store contract against memory and PGlite. A separate
PostgreSQL CI job uses independent driver connections to prove row-lock and
`SKIP LOCKED` behavior for lifecycle and cleanup workers. Local runs enable it
with `FILEPACK_POSTGRES_URL`. PGlite also applies the additive D-028 migration
to an M2-shaped schema and verifies linked and orphan cleanup backfills. It
also applies D-031. Native PostgreSQL proves multipart session and receipt
write races through independent connections.

M4 runs real `Request` and `Response` tests for strict routing, auth count,
safe serialization, streamed JSON limits, local capability transfer, base-path
isolation, retry semantics, inline media headers, and byte ranges. A package integration test
uses concrete local storage and memory record adapters for upload,
verification, download, and deletion.

M5B has deterministic XHR and control seams for network, timing, progress, and
race tests. Type tests prove route-name and route-input inference. A build test
proves emitted JavaScript has no runtime `@filepack/core` import. One integration
test runs the same public client call through a real core handler with memory
records and local storage, then through a direct S3-compatible target shape.
The separately gated MinIO browser suite launches Chromium from fixed origin
`http://127.0.0.1:4173`, sends real signed single and multipart PUTs, and
verifies JavaScript can read the multipart `ETag`. Community MinIO uses the
isolated container's exact `MINIO_API_CORS_ALLOW_ORIGIN` setting; the suite does
not use unsupported per-bucket CORS calls. Run it with the MinIO environment
from `OBJECT_STORAGE.md`, `FILEPACK_S3_BROWSER_INTEGRATION=1`, and:

```sh
pnpm --filter @filepack/storage-s3 test:browser
```

The private Next.js playground has a separate Playwright gate. It starts a real
App Router development server, uploads through the Filepack route handler, and
asserts completion returns a stable file ID. Ordinary unit tests do not install
or require a browser.

Package release evidence runs through `pnpm release:dry-run`. It tests the
publish-script safety rules, validates all six tarballs, and installs them in a
temporary external consumer. The tag workflow adds exact-commit AWS proof
before any npm write. See `RELEASE.md`.
