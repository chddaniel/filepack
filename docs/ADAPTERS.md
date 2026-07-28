# Filepack adapter contracts

> Status: record adapters implemented through D-026. Storage adapters remain
> pending. Exact TypeScript shapes live in `API_REFERENCE.md`.

## ObjectStorage

`ObjectStorage` is provider-neutral and Web-standard. It must provide:

| Operation         | Responsibility                                               | v0 invariant                                                                               |
| ----------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `prepareUpload`   | Create a short-lived target for one generated attempt key    | Direct target signs type, expiry, and create-only write; local may return a handler target |
| `writeObject`     | Accept handler-proxied bytes as `ReadableStream<Uint8Array>` | Used for local development; create-only semantics apply                                    |
| `inspectObject`   | Return provider-observed object facts                        | Never trusts client size/type; absent object is distinguishable                            |
| `prepareDownload` | Create private attachment download target                    | Returns direct target or temporary handler capability; never public or inline              |
| `openDownload`    | Redeem one handler download capability into a Web stream     | Capability chooses the object and enforces expiry; callers cannot request arbitrary keys   |
| `deleteObject`    | Remove an object                                             | Repeating delete succeeds when object is already absent                                    |

The internal result of `prepareUpload` distinguishes direct and handler-proxy
delivery so Filepack can dispatch correctly. Browser responses always expose
only URL, `PUT` method, required headers, and expiry.

`ObjectStorage` does not list objects, expose arbitrary key-based reads, use
Node stream types, implement multipart/resumability, or surface S3-specific
commands. `openDownload` is valid only for a capability previously returned by
that adapter's handler-mode `prepareDownload` result.

Direct download targets contain no required request headers. S3-compatible
adapters encode attachment response disposition into the signed URL so the
safe outward `{ url, expiresAt }` result loses no required request data.

## Required adapter tests

Every adapter must prove create-only writes, metadata inspection, attachment
download behavior, idempotent deletion, expiry handling, and no credential
leak in browser target data. Handler-download adapters must also prove
capability/object binding, expiry, single-purpose redemption, and no arbitrary
key access. S3-compatible tests must exercise AWS-compatible semantics; local
tests must exercise handler-proxied bytes.

## FileRecordStore

Core generates cryptographically random opaque IDs for records and attempts.
The store must not generate alternate identities or expose arbitrary record
patching. It provides semantic operations:

| Operation                         | Responsibility                                      | v0 invariant                                                                                          |
| --------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `createPending`                   | Persist one pending record and active attempt       | One atomic creation; record owner comes from trusted actor                                            |
| `getAttemptForCompletion`         | Retrieve one owner-scoped attempt lifecycle result  | Active returns expected object facts; completed returns the same ready record; terminal cannot revive |
| `getActiveAttemptForTransfer`     | Retrieve one active attempt for local handler PUT   | Server-only and capability-gated; never returns terminal attempts                                     |
| `completeAttempt`                 | Adopt verified object and ready record              | Atomically completes exactly once; repeat returns same ready record                                   |
| `terminateAttempt`                | Fail, abort, or expire active attempt               | Terminal transition cannot be revived                                                                 |
| `getReadyFile`                    | Retrieve one ready record                           | Never returns pending/terminal records as files                                                       |
| `listReadyFilesByOwner`           | Keyset-paginate a user's ready files                | Owner-scoped; cursor opaque; no broad listing policy                                                  |
| `markReadyFileDeleted`            | Revoke a ready file                                 | Atomically changes `ready` to `deleted`; repeat is safe                                               |
| `claimExpiredAttempts`            | Claim stale active attempts for cleanup             | Concurrent workers cannot clean same attempt twice                                                    |
| `claimObjectCleanup`              | Lease pending physical deletion work                | Failed or abandoned leases become reclaimable; concurrent workers cannot hold the same live claim     |
| `completeObjectCleanup`           | Acknowledge successful idempotent physical deletion | Only the matching live claim completes cleanup                                                        |
| `listReadyFilesForReconciliation` | Traverse ready records for trusted maintenance      | Opaque cursor; never exposed through user listing or handler APIs                                     |

Adapters provide atomicity within these semantic calls. They do not expose a
generic transaction callback to core. `markReadyFileDeleted` happens before
physical object deletion, so a storage-delete failure cannot leave a downloadable
record; reconciliation retries object cleanup.

`terminateAttempt`, `claimExpiredAttempts`, and `markReadyFileDeleted`
atomically enqueue object cleanup when an object may exist. Cleanup workers
lease that durable work, call idempotent `deleteObject`, then acknowledge the
claim. Lease expiry recovers worker crashes.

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
