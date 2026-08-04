# Filepack — v0 MVP

> Status: approved v0 target. The server lifecycle, record adapters,
> object-storage adapters, Web handler, and browser client are implemented through D-034 M5B.
> D-030 moves Chatpack integration out of Filepack. M5A implements the D-031
> server-side multipart resumability foundation. D-034 fixes the browser client.
> D-035 separates repository release preparation from external certification.

## Goal

Prove that a developer can add secure uploads with one route definition, one
server handler, and one client call.

## In scope

- Named upload routes
- Allowed file types, maximum size, and maximum count
- Application-provided authentication, route upload authorization, and global
  file-access authorization with owner-only defaults
- Server-generated object keys
- Direct browser uploads to production object storage using signed targets
- Create-only signed PUT targets for AWS S3 and Cloudflare R2; temporary
  handler PUT targets for local development
- Provider-native multipart transfer for large files, with durable resume at
  completed-part boundaries
- Upload progress, cancellation, retry, and clear errors
- Object verification before completion
- Stable file records, metadata retrieval, owner-scoped paginated listing,
  authorized private attachment downloads, and idempotent deletion
- Route metadata and JSON-compatible custom metadata, validated by the route
- Separate expiring upload attempts; non-ready records are never attachable,
  listable, downloadable, or deletable as files
- `FileRecordStore` contract and memory reference
- Local storage for development through a temporary same-origin handler PUT
- One S3-compatible adapter for AWS S3 and Cloudflare R2
- Terminal zero-byte markers that settle late upload authority before deletion
- Headless browser client
- Framework-neutral server handler
- A documented handoff for Chatpack's external `chatpack/file` integration

Routes may allow images, videos, PDFs, or any other file type. v0 keeps simple
single-request uploads and adds multipart transfer for large files.

## Not in v0

- Managed Filepack storage
- Public files or public delivery
- File replacement, ownership transfer, folders, search, or media-library UI
- Durable user-managed temporary files; only upload attempts expire
- React components or upload widgets
- Image or video transformations
- Virus-scanning integration or content inspection
- Media preview UI, thumbnails, transcoding, scanning, or variants
- Cloudinary or Uploadcare feature parity
- Remote URL imports
- Billing or quotas

Replacing an application reference is an application operation: upload a new
file record, then update the application's reference. Filepack v0 does not
mutate an existing file into a replacement.

Files are private by default. Filepack issues temporary, authorized download
targets with attachment disposition. Explicit inline delivery is limited to
configured safe media MIME types.

## Approved route API foundations

Routes are a plain object. Each route uses a `route()` helper for narrow
generic inference and may declare an `input` compatible with Standard Schema
v1. Filepack does not require or bundle a validation library. The schema runs
only on the trusted server before authorization and upload planning; its parsed
output is the route metadata persisted with the file record.

Route metadata must be JSON-compatible after parsing. Filepack rejects values
that cannot be represented in JSON rather than silently dropping or coercing
them. Metadata is limited to depth 64, 10,000 aggregate nodes, and 1 MiB of
UTF-8 encoded JSON. Clients receive input types from an exported, type-only
router alias; they do not import a server instance at runtime.

The core factory is `createFilepack`; its direct lifecycle operations are
implemented in M1. Local, S3, and R2 adapter configuration is implemented in
M3, including settlement-aware cleanup from D-028. D-029 fixes handler paths
and serialization. D-034 fixes browser-client names and task behavior.

```ts
import { z } from "zod";

export const routes = {
  messageAttachment: route({
    input: z.object({ conversationId: z.string() }),
    accepts: ["image/*", "video/*", "application/pdf"],
    maxFileSize: 25 * 1024 * 1024,
    maxFileCount: 10,
    authorizeUpload: ({ actor, input }) =>
      canAttach(actor, input.conversationId),
  }),
} as const;

export type AppFilepackRouter = typeof routes;
```

Zod is illustrative only. Any Standard Schema v1-compatible validator may be
used. The client will use `AppFilepackRouter` as a type parameter only.

The memory record store is for tests and local development. Production apps
must use persistent records.

```ts
const task = filepackClient.upload({
  route: "messageAttachment",
  input: { conversationId },
  files: [selectedFile],
  onProgress: ({ transferredBytes, confirmedBytes }) => {},
});

const results = await task.result;
```

## External Chatpack handoff

Filepack does not publish a Chatpack package. Chatpack implements
`chatpack/file`. The retained integration design requires it to:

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
6. A stopped multipart upload can resume from its completed-part boundary.
7. Core, storage, and record adapters pass contract tests.

## Next

Future scope may evaluate asset-management capabilities: public delivery,
replacement, ownership transfer, folders, search, scanning, and
transformations. None is committed until separately approved. tus, arbitrary
byte-offset resume, browser file persistence, and cross-device resume remain
outside v0.
