# Object storage setup

Filepack v0 supports development disk storage, AWS S3, and Cloudflare R2. The
host creates and owns every directory, bucket, credential, permission, and CORS
rule. Filepack never provisions them.

## Local development

```ts
import { localAdapter } from "@filepack/storage-local";

const storage = localAdapter({
  directory: "/absolute/path/to/.filepack-objects",
});
```

The directory must be absolute. Filepack creates it when absent. Completed
objects and MIME metadata survive restart. Temporary capabilities live only in
the adapter process, so restart invalidates pending upload and download
targets. Multipart session metadata and completed part bytes also survive
restart. The caller can request fresh targets for remaining parts. Run one
application process and do not use this adapter in production.

Local multipart completion is crash-idempotent. If the correct final object was
published before session cleanup, a retry verifies it against the durable
pre-publication size and SHA-256 fingerprint and removes the stale session
without requiring already-cleaned part files. A different object
at the same key is preserved and causes `UPLOAD_CONFLICT`. Abort removes parts
before session metadata, reports non-`ENOENT` filesystem failures, and revokes
all process-local part capabilities only after durable removal succeeds.

Object files are private implementation data. Do not rename, link, or edit them.
Terminal lifecycle operations atomically replace an exact object with a
zero-byte marker. Filepack retains that marker through its settlement window.
Local adapter instances that resolve to the same directory coordinate
same-key publication, sealing, and deletion in one process. A transfer that
finishes streaming after a seal or delete cannot publish afterward.

## AWS S3

```ts
import { S3Client } from "@aws-sdk/client-s3";
import { s3Adapter } from "@filepack/storage-s3";

const storage = s3Adapter({
  client: new S3Client({ region: "us-east-1" }),
  bucket: "private-files",
});
```

Use the normal AWS credential chain or another server-only credential provider.
The supplied identity needs these object permissions under Filepack's key
prefix:

- `s3:PutObject`
- `s3:GetObject` for both `HeadObject` verification and signed downloads
- `s3:DeleteObject`
- `s3:AbortMultipartUpload`

AWS authorizes multipart creation, part upload, and completion through
`s3:PutObject`; abort needs the separate action shown above.

Conditional multipart completion has two distinct outcomes. A provider `409
ConditionalRequestConflict` fails the attempt permanently. Core aborts the old
session and settles its object key, and the caller must create a new upload
plan. A provider `412 PreconditionFailed` preserves the existing object. The
adapter aborts the losing multipart session before core inspects the existing
object. If that abort fails, completion returns the storage failure so a retry
can finish settlement. An unrelated HTTP `409` remains a temporary storage
failure.

After the server completes a multipart session, an absent object is terminal.
Core fails the attempt, aborts the old session idempotently, and settles the
object key. This also covers an object that disappears after a `412` response
but before inspection. A cleanup failure returns `STORAGE_UNAVAILABLE`; a later
completion retry settles cleanup without repeating provider completion.

It also needs `s3:ListBucket` on the bucket resource. Filepack never lists
objects, but Amazon S3 returns `404` for a missing `HeadObject` only when this
permission is present; without it, S3 returns `403` and Filepack reports
`STORAGE_UNAVAILABLE`. Filepack also uses `HeadBucket` to distinguish AWS's
generic `HeadObject` 404 from a missing or inaccessible bucket. Scope the
bucket permission with Filepack's key prefix when possible. Bucket-creation
permission is not required.

`s3:PutObject` also authorizes trusted terminal-marker replacement. This
server-only write is not presigned for browser use. Keep bucket versioning and
retention policy behavior in mind: Filepack settles the current key, but cannot
erase provider-retained historical versions.

Keep S3 Block Public Access enabled. `s3Adapter` preserves the host client's
resolved signing configuration, including region, endpoint, credentials,
global-endpoint behavior, and path-style settings. It disables optional SDK
payload checksums only in an internal presigning client because v0 has no
planned browser checksum.

See [Amazon S3 PutObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html)
[Amazon S3 HeadObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html),
and [S3 presigned uploads](https://docs.aws.amazon.com/AmazonS3/latest/userguide/PresignedUrlUploadObject.html).

## Cloudflare R2

```ts
import { r2Adapter } from "@filepack/storage-s3";

const storage = r2Adapter({
  accountId: process.env.CLOUDFLARE_ACCOUNT_ID!,
  bucket: "private-files",
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  },
});
```

Create an R2 API token scoped to object read and write for this bucket.
`r2Adapter` supports the default R2 jurisdiction. It uses
`https://<accountId>.r2.cloudflarestorage.com`, region `auto`, and the same
implementation as `s3Adapter`. Presigned URLs use the S3 API domain, not a
custom domain.

For an EU or FedRAMP jurisdiction bucket, construct an `S3Client` with the
jurisdiction endpoint and pass it to `s3Adapter`:

```ts
import { S3Client } from "@aws-sdk/client-s3";
import { s3Adapter } from "@filepack/storage-s3";

const client = new S3Client({
  region: "auto",
  endpoint: `https://${process.env.CLOUDFLARE_ACCOUNT_ID}.eu.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID!,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY!,
  },
});

const storage = s3Adapter({ client, bucket: "private-files-eu" });
```

Use `.fedramp.r2.cloudflarestorage.com` instead of `.eu` for an enabled
FedRAMP account.

See [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)
[R2 S3 compatibility](https://developers.cloudflare.com/r2/api/s3/api/), and
[R2 jurisdiction endpoints](https://developers.cloudflare.com/r2/reference/data-location/).

## Browser CORS

Direct browser PUTs send signed `Content-Type` and `If-None-Match` headers.
Multipart part PUTs require browser access to the provider `ETag` response
header. Add
only trusted application origins. An AWS S3 or R2 bucket CORS rule can use:

```json
[
  {
    "AllowedOrigins": ["https://app.example.com"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["Content-Type", "If-None-Match"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

Add `GET` only if application code fetches signed downloads with CORS. Normal
top-level attachment navigation does not need JavaScript response access. Do
not use `*` origins with private application data.

## Real S3-compatible tests

The dedicated CI job starts pinned MinIO and sets:

```text
FILEPACK_S3_INTEGRATION=1
FILEPACK_S3_ENDPOINT=http://127.0.0.1:9000
FILEPACK_S3_REGION=us-east-1
FILEPACK_S3_ACCESS_KEY_ID=...
FILEPACK_S3_SECRET_ACCESS_KEY=...
```

Then run:

```sh
pnpm --filter @filepack/storage-s3 test:integration
```

For real-browser CORS evidence, install Chromium and enable the separate suite:

```sh
pnpm --filter @filepack/storage-s3 exec playwright install --with-deps chromium
FILEPACK_S3_BROWSER_INTEGRATION=1 \
  pnpm --filter @filepack/storage-s3 test:browser
```

Community MinIO does not support the S3 per-bucket CORS configuration calls.
Start an isolated MinIO container with this exact test origin instead:

```sh
docker run --detach --name filepack-minio \
  --publish 9000:9000 \
  --env MINIO_ROOT_USER="$FILEPACK_S3_ACCESS_KEY_ID" \
  --env MINIO_ROOT_PASSWORD="$FILEPACK_S3_SECRET_ACCESS_KEY" \
  --env MINIO_API_CORS_ALLOW_ORIGIN="http://127.0.0.1:4173" \
  minio/minio:RELEASE.2025-09-07T16-13-09Z server /data
```

The browser suite serves its page at fixed origin
`http://127.0.0.1:4173`, creates and removes only
`filepack-browser-integration`, uploads through Chromium, and verifies
JavaScript-readable multipart `ETag`. It does not call `PutBucketCors` or
`DeleteBucketCors`. Do not point it at a shared service. Do not replace the
exact origin with `*` for private application data.

The integration suite creates and removes only its `filepack-integration`
bucket. Point it only at an isolated test service or account.

Real AWS and R2 conditional-completion proofs are separately environment
gated. They create and remove only random `filepack-provider-proof/` keys:

```text
FILEPACK_AWS_INTEGRATION=1
FILEPACK_AWS_BUCKET=...
FILEPACK_AWS_REGION=...
FILEPACK_AWS_ACCESS_KEY_ID=...
FILEPACK_AWS_SECRET_ACCESS_KEY=...

FILEPACK_R2_INTEGRATION=1
FILEPACK_R2_BUCKET=...
FILEPACK_R2_ACCOUNT_ID=...
FILEPACK_R2_ACCESS_KEY_ID=...
FILEPACK_R2_SECRET_ACCESS_KEY=...
```

Run `pnpm --filter @filepack/storage-s3 test`. On 2026-07-30, the MinIO suite
passed all eight integration cases and the credentialed R2 proof passed. The
AWS proof could not exercise provider behavior because no accessible bucket
was available. ADR 0035 keeps AWS proof in the M7B external certification gate.
Do not weaken
the publication condition to make a provider test pass. The fast HTTP fixture
proves the ADR 0032 control flow; it is not credentialed provider proof.
