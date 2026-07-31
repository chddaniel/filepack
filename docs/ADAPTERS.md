# Filepack adapter contracts

> Status: adapters are implemented through D-032 M5A and consumed by the D-034
> browser client. Exact
> TypeScript shapes live in `API_REFERENCE.md`.

## ObjectStorage

`ObjectStorage` is provider-neutral and Web-standard. It must provide:

| Operation         | Responsibility                                               | v0 invariant                                                                               |
| ----------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `prepareUpload`   | Create a short-lived target for one generated attempt key    | Direct target signs type, expiry, and create-only write; local may return a handler target |
| `writeObject`     | Accept handler-proxied bytes as `ReadableStream<Uint8Array>` | Used for local development; create-only semantics apply                                    |
| `inspectObject`   | Return provider-observed object facts                        | Never trusts client size/type; absent object is distinguishable                            |
| `prepareDownload` | Create private attachment download target                    | Returns direct target or temporary handler capability; never public or inline              |
| `openDownload`    | Redeem one handler download capability into a Web stream     | Capability chooses the object and enforces expiry; callers cannot request arbitrary keys   |
| `sealObject`      | Replace or create a trusted zero-byte terminal marker        | Same exact key; idempotent; blocks late create-only PUTs                                   |
| `deleteObject`    | Remove a settled marker or object                            | Repeating delete succeeds when object is already absent                                    |

The internal result of `prepareUpload` distinguishes direct and handler-proxy
delivery so Filepack can dispatch correctly. Browser responses always expose
only URL, `PUT` method, required headers, and expiry.

`ObjectStorage` may expose the optional provider-neutral `multipart`
capability. It creates and aborts sessions, prepares bounded part targets,
redeems local part targets, and completes from ordered receipts. It does not
list objects, expose arbitrary key-based reads, use Node stream types, or
surface S3-specific commands. Provider session IDs remain internal.
`openDownload` is valid only for a capability previously returned by
that adapter's handler-mode `prepareDownload` result.

Direct download targets contain no required request headers. S3-compatible
adapters encode attachment response disposition into the signed URL so the
safe outward `{ url, expiresAt }` result loses no required request data.

## Implemented storage adapters

`@filepack/storage-local` exposes `localAdapter({ directory })`. The directory
must be absolute. Object keys are hashed into fixed filenames; one atomic file
contains trusted metadata and bytes. Upload and download capabilities are
opaque, expiring, and process-local. Multipart session metadata and completed
part bytes are durable, so a restarted process can issue fresh targets for
remaining parts. The adapter is for one development process only.

`@filepack/storage-s3` exposes `s3Adapter({ client, bucket })` and
`r2Adapter({ accountId, bucket, credentials })`. The R2 factory configures its
default-jurisdiction S3 API endpoint and region `auto`, then delegates to the
same S3-compatible engine. Other R2 jurisdictions use `s3Adapter` with a
host-configured endpoint. Direct PUT targets sign the content type and
create-only condition. Direct GET targets sign attachment disposition.
Handler transfer methods do not expose arbitrary S3 reads or writes.
Both factories expose the same multipart capability and conditionally create
the final object during trusted completion. They report a final provider `409`
as terminal `UPLOAD_ATTEMPT_FAILED`. On `412`, they preserve the existing object
and abort the losing session before returning for core inspection.

Both packages convert provider or filesystem failures to stable Filepack
errors. `inspectObject` returns `null` only for an absent object. See
[`OBJECT_STORAGE.md`](./OBJECT_STORAGE.md) for setup.

The browser client does not branch on adapter type. Local handler targets and
direct S3/R2 targets share one upload task. Adapter target headers are copied to
XHR exactly; authenticated control headers are not. Multipart direct adapters
must expose each successful part ETag through browser CORS.

## Required adapter tests

Every adapter must prove create-only writes, metadata inspection, attachment
download behavior, idempotent sealing and deletion, late-target replay
rejection, expiry handling, and no credential leak in browser target data.
Handler-download adapters must also prove
capability/object binding, expiry, single-purpose redemption, and no arbitrary
key access. S3-compatible tests must exercise AWS-compatible semantics; local
tests must exercise handler-proxied bytes. Multipart adapters must also run the
shared multipart suite, prove abort idempotency and late-target rejection, and
prove create-only final publication against each supported real provider.

## FileRecordStore

Core generates cryptographically random opaque IDs for records and attempts.
The store must not generate alternate identities or expose arbitrary record
patching. It provides semantic operations:

| Operation                         | Responsibility                                      | v0 invariant                                                                                          |
| --------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `createPending`                   | Persist one pending record and active attempt       | One atomic creation; record owner comes from trusted actor                                            |
| `getAttemptForCompletion`         | Retrieve one owner-scoped attempt lifecycle result  | Active returns expected object facts; completed returns the same ready record; terminal cannot revive |
| `getActiveAttemptForTransfer`     | Retrieve one active attempt for local handler PUT   | Server-only and capability-gated; never returns terminal attempts                                     |
| `attachMultipartSession`          | Compare-and-set one trusted provider session        | One concurrent session wins; losing candidates are aborted                                            |
| `recordMultipartParts`            | Persist bounded provider part receipts              | Same ETag is idempotent; different ETag conflicts; output stays sorted                                |
| `completeAttempt`                 | Adopt verified object and ready record              | Atomically completes exactly once; repeat returns same ready record                                   |
| `terminateAttempt`                | Fail, abort, or expire active attempt               | Terminal transition cannot be revived                                                                 |
| `getReadyFile`                    | Retrieve one ready record                           | Never returns pending/terminal records as files                                                       |
| `listReadyFilesByOwner`           | Keyset-paginate a user's ready files                | Owner-scoped; cursor opaque; no broad listing policy                                                  |
| `markReadyFileDeleted`            | Revoke a ready file and return its cleanup target   | Atomically changes `ready` to `deleted`; repeat re-enqueues missing cleanup work                      |
| `claimExpiredAttempts`            | Claim stale active attempts for cleanup             | Concurrent workers cannot clean same attempt twice                                                    |
| `claimObjectCleanup`              | Lease pending seal or final-delete work             | Sealed jobs remain unavailable before `deleteAfter`; one live claim per key                           |
| `deferObjectCleanup`              | Persist successful settlement and release its lease | Only the matching live generation may defer; stale claims cannot mutate work                          |
| `completeObjectCleanup`           | Acknowledge successful final marker deletion        | Matching live claim and `deleteAfter` are both required                                               |
| `listReadyFilesForReconciliation` | Traverse ready records for trusted maintenance      | Opaque cursor; never exposed through user listing or handler APIs                                     |

Adapters provide atomicity within these semantic calls. They do not expose a
generic transaction callback to core. `markReadyFileDeleted` happens before
object sealing, so a storage failure cannot restore a downloadable record;
reconciliation retries object cleanup.

`terminateAttempt`, `claimExpiredAttempts`, and `markReadyFileDeleted`
atomically enqueue object cleanup with the attempt-derived `deleteAfter` when
an object may exist. Cleanup workers lease that work, call idempotent
`sealObject`, and durably defer before settlement. At or after `deleteAfter`,
they call `deleteObject` and acknowledge the claim. Lease expiry recovers
worker crashes.

Deletion returns its persisted cleanup target with the tombstone. Core must use
that target instead of recomputing settlement from current configuration.

`listReadyFilesForReconciliation` is server-maintenance-only. It does not
broaden owner-scoped application listing and must never be routed to a browser.

`getAttemptForCompletion` is a semantic read, not generic attempt access. Core
uses its active result to inspect storage before calling `completeAttempt`.
Ownership remains part of the lookup, and the later state transition remains
atomic against abort, expiry, and concurrent completion.

`getActiveAttemptForTransfer` is used only after a local handler request
presents its upload capability. It accepts no owner because the target
capability is the transfer authority. Unknown and terminal attempts return the
same `null` result; the later storage write still validates capability binding
and expiry.

`@filepack/adapter-memory` is development/test-only and is the reference
implementation for record-adapter authors. `@filepack/adapter-drizzle` is the
first production adapter. It uses fixed
PostgreSQL tables, requires a transaction-capable Drizzle PostgreSQL driver,
and never auto-migrates. Hosts retain migration and database ownership. See
[`RECORD_STORES.md`](./RECORD_STORES.md).
