# Filepack v0 upload protocol

> Status: server protocol and browser orchestration implemented through D-034 M5B.

## Boundary

Production bytes go directly to AWS S3 or Cloudflare R2. Local development
bytes go through a temporary Filepack handler PUT endpoint. Both return the
same browser-visible single-target shape. Large files receive a multipart plan:

```ts
{
  kind: "single";
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresAt: string;
}
```

```ts
{
  kind: "multipart";
  partSize: number;
  partCount: number;
  expiresAt: string;
}
```

Targets are bearer capabilities. They contain no storage credentials and are
valid only for one generated `UploadAttempt` key and a short, server-controlled
lifetime.

## Operations

Paths below are relative to Filepack's handler base path.

| Operation        | Method and path                                     | Authority         | Input                                                                             | Result                             |
| ---------------- | --------------------------------------------------- | ----------------- | --------------------------------------------------------------------------------- | ---------------------------------- |
| Create plans     | `POST /uploads`                                     | host auth         | `{ route, routeInput?, files }`                                                   | `201 { plans }`                    |
| Get upload state | `GET /uploads/:attemptId`                           | host auth         | none                                                                              | `200` safe upload status           |
| Prepare parts    | `POST /uploads/:attemptId/parts/prepare`            | host auth         | `{ partNumbers }`                                                                 | `200 { targets }`                  |
| Record parts     | `POST /uploads/:attemptId/parts/record`             | host auth         | `{ parts }`                                                                       | `200` safe upload status           |
| Transfer bytes   | `PUT /uploads/:attemptId/content`                   | capability header | exact content type and byte body; a null body is valid only for expected size `0` | `204`                              |
| Transfer part    | `PUT /uploads/:attemptId/parts/:partNumber/content` | capability header | exact content type and byte body                                                  | `204`, `ETag` header               |
| Complete         | `POST /uploads/:attemptId/complete`                 | host auth         | no operation input                                                                | `200 { file }`                     |
| Abort            | `POST /uploads/:attemptId/abort`                    | host auth         | no operation input                                                                | `200 { status: "aborted" }`        |
| List files       | `GET /files?cursor&limit`                           | host auth         | strict optional query                                                             | `200 { files, nextCursor? }`       |
| Get file         | `GET /files/:fileId`                                | host auth         | none                                                                              | `200 { file }`                     |
| Prepare download | `POST /files/:fileId/download`                      | host auth         | optional `{ delivery: "attachment" or "inline" }`                                 | `200 { url, expiresAt, delivery }` |
| Delete file      | `DELETE /files/:fileId`                             | host auth         | none                                                                              | `200 { status: "deleted" }`        |
| Download bytes   | `GET /downloads/v1.:capability`                     | URL capability    | optional single `Range: bytes=...`                                                | private byte stream                |

All paths are relative to the normalized handler base path. Matching is exact.
A recognized path with the wrong method returns `405` and `Allow`. Other paths
return `404`.

POST control requests require `application/json`. The create-plans body is
decoded as strict UTF-8 while streaming and is limited to 2 MiB. Unknown
top-level fields are invalid. List queries reject unknown or duplicate fields.
Malformed and empty cursors are invalid requests. Part batches contain 1 to 16
unique, valid parts. Receipt ETags are bounded printable provider values.
Complete and abort accept no operation body. Prepare download accepts no body
or one strict JSON field, `delivery`. All JSON responses use
`Cache-Control: no-store`.

Attachment is default. Inline is limited to the configured safe media MIME
allowlist. Handler range responses use `206`, `Content-Range`, and
`Accept-Ranges: bytes`; malformed or unsatisfiable ranges return `416` with
`RANGE_NOT_SATISFIABLE`.

Handler errors use this safe envelope:

```json
{
  "error": {
    "code": "INVALID_REQUEST",
    "message": "The request is invalid.",
    "retryable": false
  }
}
```

The server validates descriptors and route input before creating a plan.
Descriptors are untrusted preflight data, not final file facts. The response
does not expose a pending file through file-management APIs; completion first
returns the ready record.

## Production PUT

The S3-compatible adapter returns a presigned PUT target for a fresh random
attempt key. It signs these required request conditions:

- `Content-Type`, matching the accepted declared type;
- `If-None-Match: *`, making the object create-only;
- short target expiry.

Create-only PUT prevents a replayed target from overwriting a successful
upload. If browser retry receives `412 Precondition Failed`, it calls complete:
the first PUT may already have succeeded. The adapter must use only provider
capabilities supported by both first production providers.

When an attempt becomes failed, aborted, expired, or deleted, trusted server
code replaces or creates its exact key with a zero-byte terminal marker. The
marker makes any still-valid create-only PUT fail. Filepack retains it until
the upload target expiry plus `cleanupSettlementSeconds`, then deletes it.
Settlement defaults to 604,800 seconds.

## Local PUT

The local adapter returns this same-origin temporary handler target:

```text
PUT {basePath}/uploads/{attemptId}/content
x-filepack-upload-capability: <opaque capability>
```

The handler retrieves only an active attempt, rejects an absent, expired, or
terminal attempt identically, checks the request content type, then streams the
bytes to local development storage. A Web `Request` with no body is accepted
for an active attempt whose expected size is exactly `0`; the handler converts
it to an empty `ReadableStream`. A null body remains invalid for every
non-zero single upload and for every multipart part. An empty `Blob` body uses
the normal stream path. Storage validates capability binding and expiry. A
race with abort or expiry may write bytes first, but trusted marker replacement
settles the exact key and prevents readiness. Durable cleanup retries sealing,
retains the marker through settlement, then deletes it. This is
development-only; Filepack does not claim local disk follows the production
direct-upload topology.

## Multipart resume

Multipart is selected only when the adapter exposes the optional capability
and the accepted size reaches the configured threshold. Defaults are 100 MiB,
8 MiB preferred parts, and a 24-hour attempt. Each non-final part is 5 MiB to
5 GiB. The final part may be smaller than 5 MiB. A transfer has at most 10,000
parts and 5 TiB total. Set `multipart: false` to keep single PUT.

The status response lists completed part numbers, not provider session IDs or
object keys. Prepare creates targets only for requested missing parts. Direct
targets bind the provider session and part number. Local targets use:

```text
PUT {basePath}/uploads/{attemptId}/parts/{partNumber}/content
x-filepack-upload-capability: <opaque capability>
```

The browser reads each successful part `ETag`, records receipts in batches,
and can later resume from the completed-part boundary after the caller supplies
the original `File` or `Blob`. Final provider completion runs on the server.
It uses ordered durable receipts, conditionally publishes the final key, then
performs the normal size, MIME, and atomic readiness checks.

After server-driven multipart completion returns, a definitively absent object
fails the attempt. Core aborts the old session and settles the key. It does not
return `OBJECT_NOT_READY`, because no valid client publication remains in
flight. Cleanup failure stays retryable, but the attempt stays failed and later
completion calls retry cleanup only.

Abort, expiry, and cleanup abort an attached incomplete provider session before
D-028 marker settlement. A provider lifecycle rule remains a backup for a
session lost during an unrecoverable process failure.

## Local download target

Handler-mode private downloads use:

```text
GET {basePath}/downloads/v1.{encodeURIComponent(capability)}
```

The `v1.` wire prefix prevents URL dot-segment normalization. The handler
requires the prefix, decodes the remaining segment once, and passes the opaque
capability to `openDownload`. Encoded slash, backslash, dot, dot-dot, percent,
and Unicode values remain capability data. Adapters do not need to restrict
capabilities to base64url. Empty, malformed, unknown, and expired values expose
no object metadata.

## Completion and verification

Completion performs an owner-scoped semantic attempt lookup. An active attempt
supplies the generated object key and expected facts. Core verifies that object
through storage and compares provider-observed size and stored request metadata
with the plan and route limits. On success, it atomically completes the attempt
and readies the record. A completed lookup returns the same ready record;
terminal attempts cannot be revived.

The client may retry completion after network loss or temporary object
visibility failure. Permanent mismatch fails the attempt and record. Aborting
or expiring an attempt prevents readiness. Terminal lookup returns the cleanup
target so core can retry trusted sealing. If settlement already passed, the
worker seals and immediately deletes the marker.

Filepack does not inspect bytes or assert that declared MIME type reflects file
contents in v0. It does not require client checksums in v0; ETag/checksum use
and verification capabilities remain storage-contract decisions.

## Browser requirements

The client uses XHR for PUT progress and cancellation, then `fetch` for
control operations. The host configures S3/R2 CORS to allow PUT from intended
origins and the signed request headers and to expose `ETag`. No storage
credential is sent to the browser.

Control headers apply only to Filepack handler requests. They are never copied
to direct or local target PUT requests. Complete and abort use JSON content type
with no request body, as required by the handler.

Planning is not retried after an ambiguous response because it is not
idempotent. Single transfer ambiguity and `412` call completion before another
PUT. Multipart prepares and records no more than 16 parts per call. It slices
the original Blob at exact server geometry, records exposed printable ETags,
and uses status to recover durable receipts after ambiguous control responses.

Pause aborts active XHR requests without aborting the attempt. Resume continues
missing multipart parts or completes an ambiguous single PUT. Cancel aborts
known attempts through the server. Only a confirmed server response produces
an `aborted` result. Reload recovery checks size and MIME type and supports only
multipart attempts; Filepack does not persist browser bytes.

See [`OBJECT_STORAGE.md`](./OBJECT_STORAGE.md) for AWS S3 and Cloudflare R2
permissions and CORS examples.
