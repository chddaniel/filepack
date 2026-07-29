# @filepack/storage-s3

Direct S3-compatible `ObjectStorage` for AWS S3 and Cloudflare R2.

```ts
import { S3Client } from "@aws-sdk/client-s3";
import { s3Adapter } from "@filepack/storage-s3";

const storage = s3Adapter({
  client: new S3Client({
    region: "us-east-1",
  }),
  bucket: "private-files",
});
```

The host owns client credentials, region, endpoint, retry behavior, and private
bucket policy. Filepack signs the accepted `Content-Type`, `If-None-Match: *`,
object key, and expiry. It disables optional SDK payload checksums only for
presigning because v0 browser uploads do not send a planned checksum.
Trusted terminal sealing uses server credentials to replace the exact key with
a zero-byte marker; browsers cannot invoke it.

Cloudflare R2's default jurisdiction has a convenience factory using the same
implementation:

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

Both factories require an existing private bucket. They do not create buckets
or configure CORS. Presigned URLs are bearer capabilities and must not be
logged or persisted. For EU or FedRAMP jurisdiction buckets, create an
`S3Client` with Cloudflare's jurisdiction endpoint and pass it to `s3Adapter`.
See the [object storage setup guide](../../docs/OBJECT_STORAGE.md).
