# Filepack — v0 MVP

> Status: planning. Keep v0 small.

## Goal

Prove that a developer can add secure uploads with one route definition, one
server handler, and one client call.

## In scope

- Named upload routes
- Allowed file types, maximum size, and maximum count
- Application-provided authentication and authorization
- Server-generated object keys
- Direct browser uploads using signed URLs
- Upload progress, cancellation, retry, and clear errors
- Object verification before completion
- `FileRecordStore` contract, memory reference, and authorized downloads
- Local storage for development
- One S3-compatible adapter for AWS S3 and Cloudflare R2
- Headless browser client
- Framework-neutral server handler
- Chatpack metadata bridge

Routes may allow images, videos, PDFs, or any other file type. v0 uses simple
single-request uploads. Multipart and resumable uploads come next.

## Not in v0

- Managed Filepack storage
- Multipart or resumable uploads
- React components or upload widgets
- Image or video transformations
- Virus scanning engine
- Media library, search, or folders
- Cloudinary or Uploadcare feature parity
- Remote URL imports
- Billing or quotas

## Public API shape

```ts
const files = createFilepack({
  auth: async (request) => getCurrentUser(request),
  storage: s3Storage({ bucket, region, endpoint }),
  records: fileRecordStore,
  routes: {
    messageAttachment: route({
      accepts: ["image/*", "video/*", "application/pdf"],
      maxFileSize: 25 * 1024 * 1024,
      maxFileCount: 10,
      authorize: ({ user, metadata }) =>
        canAttach(user, metadata.conversationId),
    }),
  },
});
```

The memory record store is for tests and local development. Production apps
must use persistent records.

```ts
const file = await filepackClient.upload(selectedFile, {
  route: "messageAttachment",
  metadata: { conversationId },
  onProgress: ({ percentage }) => {},
});
```

## Chatpack requirement

`@filepack/chatpack` must:

- accept only ready files;
- produce versioned attachment metadata;
- store stable file IDs, never signed URLs;
- resolve downloads through Filepack authorization;
- remain optional so Filepack works without Chatpack.

## Success criteria

v0 is complete when:

1. A route can restrict type, size, count, and access.
2. The same browser client can upload through local storage, S3, or R2.
3. Filepack verifies the object and returns a stable file record.
4. A user can receive an authorized download URL.
5. The same core works through a Web-standard handler.
6. Chatpack can store and read Filepack attachment references.
7. Core, storage, and record adapters pass contract tests.

## Next

Add multipart uploads for files around 100 MB and above, followed by thin
framework adapters and optional UI packages.
