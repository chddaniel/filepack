# Filepack API design

> Status: server and browser TypeScript contracts implemented through D-034 M5B. Exact
> declarations live in `API_REFERENCE.md`.

## Router declaration

An application exports a plain object of named routes. `route()` is a small
helper for TypeScript inference, not a builder or registry. Route names become
the client route union through a type-only alias such as
`type AppFilepackRouter = typeof routes`.

`route()` adds only a type-level phantom schema marker. `FilepackRouter`
constrains that marker rather than the authorization callback, avoiding strict
function-parameter variance from widening route-specific parsed input to
`unknown`. No runtime registry or builder state is added.

## Route input

`route({ input })` accepts a Standard Schema v1-compatible schema. Filepack
does not bundle a validator or privilege a vendor. Validation happens only on
the trusted server before route authorization and upload planning.

The parsed output is route metadata. It must be JSON-compatible because it is
stored and later returned as record data. Filepack must reject non-JSON output
instead of relying on `JSON.stringify` lossy behavior. There is no separate,
unvalidated client metadata field. M1 enforces depth 64, 10,000 aggregate
nodes, and 1 MiB of UTF-8 encoded JSON.

Validated descriptor MIME types are copied to ASCII lowercase before upload
authorization, persistence, signing, and completion comparison. Route patterns
remain case-insensitive.

## Type boundary

The browser client is created with the exported router type, not an imported
server value. This preserves route-name and input inference without putting
server configuration, storage credentials, or framework code in browser
bundles.

## Auth and authorization

`auth(request)` resolves the host actor once for every control request. It
returns `FilepackActor | null`, where `FilepackActor` has a non-empty `id` and
may carry host-defined fields for authorization hooks.

`route({ authorizeUpload })` runs after route-input validation and before any
record, object key, or upload target is created. Its default allows an
authenticated actor. Filepack derives `ownerId` from that actor only.

`authorizeFile({ actor, file, action })` is an optional instance-level hook for
`"readMetadata"`, `"download"`, and `"delete"`. Its default permits only the
owner. Complete and abort require the attempt owner; listing is physically
owner-scoped and has no broadening hook in v0.

## Approved M1 names

- Factory: `createFilepack`
- Direct API: `createUploadPlans`, `getUploadStatus`, `prepareUploadParts`,
  `recordUploadParts`, `completeUpload`, `abortUpload`, `getFile`,
  `listFiles`, `prepareFileDownload`, `deleteFile`, `reapExpiredUploads`,
  `runObjectCleanup`, and `reconcileReadyFiles`
- Record and storage operations: exact declarations in `API_REFERENCE.md`
- Errors: exact codes and class declaration in `ERRORS.md`

Browser client names and task behavior are fixed by D-034: factory
`createFilepackClient`, operations `upload` and `resumeUpload`, and task
controls `pause`, `resume`, `cancel`, and `result`.

## Handler boundary

M1 exposes trusted direct API calls. M4 adds `handler()` to the same core
package as a Web-standard `Request -> Response` handler. Its default base path
will be `/api/filepack`; `basePath` overrides it. Generic `fetch` and HTTP verb
aliases will let framework route files share one implementation.

`createFilepack({ basePath })` sets the instance path used by direct operations
when serializing same-origin handler targets. A handler-local `basePath`
override applies only to calls made through that handler. Both default to
`/api/filepack` and normalize to one leading slash with no trailing slash.

Upload planning, completion, and abort use the paths approved in
`UPLOAD_PROTOCOL.md`. D-029 fixes file-management paths and exact
request/response serialization.

Control routes authenticate exactly once. Capability-transfer routes use only
their temporary capability and never call the host auth hook. POST control
requests require `application/json`. Upload planning accepts only `route`,
`routeInput`, and `files` in a streamed JSON body limited to 2 MiB. File
listing accepts only one `cursor` and one positive integer `limit`. JSON
responses use `no-store`.

Handler-mode byte targets are fixed before M4 because trusted direct operations
must serialize them: upload uses
`PUT {basePath}/uploads/{attemptId}/content` with
`x-filepack-upload-capability`; download uses
`GET {basePath}/downloads/v1.{encodeURIComponent(capability)}`. The versioned
prefix prevents URL dot-segment normalization and lets opaque adapter
capabilities round-trip without a base64url restriction.

Download preparation accepts optional `delivery: "attachment" | "inline"`
and returns the selected mode with the target. Attachment is default. Inline
is allowed only for exact safe media MIME types from the built-in list,
optionally narrowed by `inlineContentTypes`. Handler download redemption
accepts one byte range and returns response-range facts for `206`; direct
S3/R2 targets remain provider-signed GETs.

Completion first performs an owner-scoped semantic attempt lookup. An active
attempt supplies the generated object key and expected facts needed for storage
inspection. A completed attempt supplies the same ready record for idempotent
retry; terminal attempts remain terminal and include their durable cleanup
target so trusted sealing can retry. The store still exposes no generic attempt
CRUD.

Multipart plans expose only part geometry and expiry. Status exposes completed
part numbers. Prepare and record accept at most 16 parts per call. Local part
targets use
`PUT {basePath}/uploads/{attemptId}/parts/{partNumber}/content`; direct part
targets stay provider signed. Object keys and provider session IDs never enter
public responses.

## Browser client boundary

The separate headless browser client uses a type-only exported router alias. It
uses `fetch` for plan/complete/abort and XHR for target PUT progress. It accepts
`AbortSignal`, reports per-file progress/results, bounds concurrent transfers,
and retries completion safely. It never imports storage credentials, Node APIs,
or UI/framework packages.

Progress separates browser-observed `transferredBytes` from durable
`confirmedBytes`. Pause stops XHR without terminating an attempt. Cancellation
reports `aborted` only after server confirmation. `resumeUpload` accepts an
attempt ID and the original file again, validates size and MIME type, and
continues only active multipart attempts from recorded parts.
