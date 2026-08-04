# Filepack

> Status: approved v0 target architecture. M1 implements the direct core
> lifecycle and adapter contracts. M2 implements memory and Drizzle/PostgreSQL
> record stores. M3 implements local, S3, and R2 object storage through D-028.
> M4 implements the Web handler through D-029. D-030 moves Chatpack
> integration out of Filepack. M5A implements the D-031 server-side multipart
> resumability foundation and D-032 conditional conflict settlement. M5B
> implements the D-034 headless browser client. D-035 separates the repository
> release foundation from external AWS and npm certification.

## Vision

Filepack is open-source file upload infrastructure for applications.

Developers define upload rules once, connect their own authentication and
storage, then upload from any frontend.

Filepack is not a storage company or media platform. It is the layer between an
application and the storage provider it already uses.

## Approved v0 product boundary

D-001, as amended by D-030 through D-034, approves a minimal secure file lifecycle:
single-request and provider-native multipart uploads, stable private file
records, metadata retrieval, owner-scoped paginated listing, authorized
download targets, idempotent deletion, and expiring upload attempts.

Public files, replacement, ownership transfer, folders, search, media UI,
scanning, transformations, remote imports, tus, arbitrary byte-offset resume,
browser file persistence, and cross-device resume are outside v0. Their later
inclusion needs a new decision; they are not implicit roadmap commitments.

## Principles

- Framework-agnostic core
- User-owned storage
- Direct-to-storage uploads
- Stable file records
- Small public API
- Provider-specific code stays in adapters

## Upload flow

```text
Browser            Filepack server            Object storage
   |                      |                          |
   | request upload      |                          |
   |-------------------->| authenticate + validate |
   |<--------------------| upload plan              |
   |------------------------------------------------>|
   | upload complete     |                          |
   |-------------------->| verify object            |
   |                      |------------------------->|
   |<--------------------| stable file record       |
```

The application server handles trust and policy. File bytes go directly from
the client to storage.

## Building blocks

### Core

Owns route definitions, validation, file lifecycle, errors, and shared types.
It does not know about React, Next.js, S3, R2, or Chatpack.

M1 implements the trusted direct API. Core also owns the Web-standard
`Request -> Response` handler added in M4. `handler()` defaults to
`/api/filepack` and accepts `basePath`, with generic `fetch` plus verb aliases
for framework route files. Future framework packages may only wrap this
handler; no `@filepack/server` package exists in v0.

The Filepack instance also accepts `basePath` so trusted direct operations can
serialize same-origin handler targets. A handler-local override affects only
operations invoked through that handler; both contexts default to
`/api/filepack`.

Routes are plain objects. A route may provide a Standard Schema v1-compatible
input schema; the trusted server validates it before authorization and persists
its bounded JSON-compatible parsed result as route metadata. M1 canonicalizes
validated MIME types to lowercase and limits metadata to depth 64, 10,000
nodes, and 1 MiB encoded JSON. Clients consume exported router types only,
never a server instance at runtime.

### Server

M4 exposes a Web-standard `Request -> Response` handler. Framework packages
only adapt that handler.

The host supplies `auth(request)`, which returns a `FilepackActor` or `null`.
Filepack derives each record owner from `actor.id`; no request body may select
an owner. Routes may reject upload creation with `authorizeUpload`. Metadata,
download, and deletion are owner-only unless the host's global
`authorizeFile` hook explicitly permits the requested action.

Control routes authenticate once through the host hook. Capability upload and
download routes do not use session authentication. The handler accepts strict
JSON and query shapes, returns safe stable error JSON, and never exposes
maintenance operations.

### Client

Uploads `File` or `Blob` values and reports progress, completion, cancellation,
and errors. Control requests use `fetch`; upload transport uses XHR for
portable progress events. Small production targets are create-only signed
PUTs. Multipart production plans use short-lived signed part targets and
server-owned final completion. Local development transfers bytes through
temporary handler targets with the same public client flow. The client is a
separate browser-only headless package. It owns typed uploads through type-only
router inference, progress, pause, part-boundary resume, `AbortSignal`
cancellation, safe retry, bounded file and part concurrency, and per-file
results. The part bound is task-global across simultaneous multipart files. UI
packages are optional and future work.

It reports browser-observed transferred bytes separately from durably confirmed
bytes. Pause keeps attempts active. Cancel reports an aborted result only after
server confirmation and interrupts ordinary control work before it sends the
separate abort request. Reload recovery requires the original file again and
is available only for multipart attempts.

### ObjectStorage

Stores bytes and creates short-lived upload or download targets. It is a
purpose-level, Web-standard contract: `prepareUpload`, `writeObject`,
`inspectObject`, `prepareDownload`, capability-scoped `openDownload`, trusted
`sealObject`, and idempotent `deleteObject`. The first production adapter
supports S3-compatible storage, including AWS S3 and Cloudflare R2. Upload
targets bind a unique attempt key, required content-type, and create-only
condition. Terminal transitions replace bytes with a zero-byte marker at that
key, so remaining upload authority cannot rematerialize original bytes.

`prepareUpload` returns an internal direct or handler-proxy target. The handler
serializes both modes into one browser HTTP target shape. `writeObject` accepts
a Web `ReadableStream` and is used for local handler-proxied bytes; it never
requires Node streams. `prepareDownload` returns a direct target or a temporary
handler capability. `openDownload` redeems only that handler capability into a
Web stream; it is not arbitrary object access. Object listing belongs to
`FileRecordStore`, not storage.

M3 provides `@filepack/storage-local` and `@filepack/storage-s3`. Local storage
requires an absolute directory, persists completed object envelopes, and keeps
temporary capabilities in one process. `s3Adapter` accepts a host-configured
`S3Client`; `r2Adapter` configures Cloudflare's default-jurisdiction endpoint
and `auto` region, then uses the same S3-compatible implementation. Other R2
jurisdictions use a host-configured `S3Client`. Neither adapter creates buckets
or configures CORS.

M5A extends this purpose-level boundary with the approved provider-native
multipart capability. Provider upload IDs remain trusted adapter data. Core never
exposes them to the browser. The server prepares bounded part targets, records
part receipts, completes the provider session, and then uses the existing
inspection and record-completion rules. Local storage implements equivalent
part behavior behind the handler.

For S3-compatible conditional completion, a final provider `409` atomically
fails the attempt and enters D-028 settlement. A `412` preserves the existing
object and aborts the losing multipart session before core inspection. An abort
failure prevents inspection so a retry can finish session settlement first.
If inspection then definitively finds no object, core fails and settles the
attempt. Server-driven multipart completion leaves no valid client publication
that could make an absent key ready later.

### Download delivery

Filepack produces temporary private download targets with attachment
disposition by default. Explicit inline targets are limited to configured safe
media MIME types. Filepack does not inspect or scan file contents, and it never
exposes public targets. Handler targets support one byte range for media
seeking; direct S3/R2 targets remain provider-native.

### FileRecordStore

Stores `ownerId`, status, object key, name, type, size, and timestamps. File
records never store an expiring signed URL as their identity. A pending record
has no adopted object key; the completed upload attempt supplies it atomically
when the record becomes ready.

It exposes semantic operations, not generic CRUD: create a pending
record/attempt, retrieve an owner-scoped attempt for completion verification,
retrieve an active attempt for capability-gated local transfer, complete or
terminate an attempt, retrieve/list ready records, mark a ready record deleted,
claim expired attempts, lease pending object cleanup, and scan ready records
through a maintenance-only reconciliation cursor. State transitions and cleanup
enqueueing are atomic. Core generates cryptographically random opaque IDs. User
listing is ready-only, owner-scoped, and keyset-paginated; deletion first
revokes record access and seals the object, then durable cleanup keeps the
marker through its persisted settlement time before physical deletion.

M2 provides `@filepack/adapter-memory` for development/tests and
`@filepack/adapter-drizzle` for production PostgreSQL persistence. The Drizzle
adapter owns fixed prefixed tables but never creates or migrates them at
runtime. Hosts apply its exported reference migration before constructing the
store.

### UploadAttempt

Represents temporary upload authority: generated object key, signed target or
other transport target, expected object conditions, expiration, and terminal
outcome. It is not a file and is never exposed through file-management APIs.

M5A adds a transfer mode and durable multipart state. One active multipart
attempt owns at most one attached provider session. Completed-part receipts are
stored independently so a later request can prepare only missing parts. The
caller must provide the original browser `File` or `Blob` again after reload.
Filepack does not persist browser bytes.

## File lifecycle

```text
FileRecord
pending -> ready -> deleted
pending -> failed | aborted | expired

UploadAttempt
active -> completed | failed | aborted | expired
```

Creating an upload plan creates one pending record and one active attempt.
Completion atomically marks the attempt completed and the record ready only
after object verification. Failed verification, client cancellation, or expiry
terminate both respective states. A terminal upload requires a new plan and
new record; retries reuse the active attempt while its target remains valid.
Each attempt persists a cleanup deadline derived from target expiry plus the
configured settlement window. Terminal transitions seal the attempt key
immediately. Cleanup defers the marker until that deadline, then deletes it
under a generation-bound lease.

`uploading` is client presentation state, never a persisted server state:
direct storage transfer cannot reliably report browser progress to Filepack.
Only ready records are attachable, listable, downloadable, or deletable as
files. Terminal records retain outcome details briefly for cleanup/audit, then
are purged under the later cleanup policy.

For multipart, abort and expiry also abort the incomplete provider session.
Final provider completion stays server-only. Readiness still requires final
object inspection and the same atomic record transition. D-028 marker
settlement remains in force for the final object and any late publication
race. Provider lifecycle cleanup is a backup for sessions created immediately
before an unrecoverable process failure.

## Chatpack integration

Filepack does not publish a Chatpack package. Chatpack owns the optional
`chatpack/file` integration. The retained handoff creates versioned attachment
metadata from ready file records and requires both host conversation
authorization and Filepack file authorization when resolving an attachment.
Message deletion never deletes files; deleted or unavailable records resolve
to explicit unavailable attachment state.

Filepack core never imports Chatpack.

Messages store stable Filepack IDs, not signed URLs or storage credentials.

```ts
{
  filepack: {
    version: 1,
    attachments: [{ id, name, contentType, size }],
  },
}
```

Clients request an authorized download URL from Filepack when rendering an
attachment.

## v0 package layout

```text
@filepack/core
@filepack/client
@filepack/storage-s3
@filepack/storage-local
@filepack/adapter-memory
@filepack/adapter-drizzle
```

No `@filepack/server`, UI, framework, transport, or scanner package exists in
v0. Framework and UI packages may be added later without changing core behavior.

## Build and release baseline

Published packages target Node 20 or newer and are ESM-first with explicit
export maps and type declarations. CJS is deferred until adopter evidence
requires it. Packages declare `sideEffects: false` only when true. Changesets
owns independent package versions and changelogs; pnpm and Turborepo remain the
workspace/build tools.

The repository version workflow creates or updates a Changesets version pull
request only. Publishing needs separate external certification and maintainer
authorization.

## Rules

- Authentication belongs to the host application.
- Validation and authorization always run on the server.
- Storage credentials never reach the browser.
- Object keys are generated by the server.
- Buckets are private by default.
- Local storage is for development only.
- Provider features must not leak into the core API.
