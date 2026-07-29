# Filepack v0 upload protocol

> Status: approved through D-028. Exact HTTP error mapping and JSON
> serialization conventions remain M4 decisions.

## Boundary

Production bytes go directly to AWS S3 or Cloudflare R2. Local development
bytes go through a temporary Filepack handler PUT endpoint. Both return the
same browser-visible target shape:

```ts
{
  url: string;
  method: "PUT";
  headers: Record<string, string>;
  expiresAt: string;
}
```

Targets are bearer capabilities. They contain no storage credentials and are
valid only for one generated `UploadAttempt` key and a short, server-controlled
lifetime.

## Operations

Paths below are relative to Filepack's handler base path.

| Operation      | Method and path                     | Trusted auth      | Input                                                                          | Result                                                                               | Idempotency                                                   |
| -------------- | ----------------------------------- | ----------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Create plans   | `POST /uploads`                     | required          | Route name, raw route input, ordered file descriptors (`name`, `type`, `size`) | One pending record, active attempt, and PUT target per descriptor, in matching order | A new call creates new plans; request-id behavior is deferred |
| Transfer bytes | `PUT target.url`                    | target capability | File bytes and exact target headers                                            | Provider/local write result                                                          | Create-only; retry after uncertain result must complete first |
| Complete       | `POST /uploads/:attemptId/complete` | required          | No client file metadata                                                        | Verified ready file record                                                           | Repeated successful calls return same ready record            |
| Abort          | `POST /uploads/:attemptId/abort`    | required          | None                                                                           | `{ status: "aborted" }`                                                              | Repeated calls leave attempt aborted                          |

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
bytes to local development storage. Storage validates capability binding and
expiry. A race with abort or expiry may write bytes first, but trusted marker
replacement settles the exact key and prevents readiness. Durable cleanup
retries sealing, retains the marker through settlement, then deletes it. This
is development-only; Filepack does not claim local disk follows the production
direct-upload topology.

## Local download target

Handler-mode private downloads use:

```text
GET {basePath}/downloads/{encodeURIComponent(capability)}
```

The capability is object-bound, short-lived, and redeemed through
`openDownload`. It appears in the URL because the approved download-target
shape has no request headers. Unknown and expired capabilities return the same
unavailable result.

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
origins and the signed request headers. No storage credential is sent to the
browser.

See [`OBJECT_STORAGE.md`](./OBJECT_STORAGE.md) for AWS S3 and Cloudflare R2
permissions and CORS examples.
