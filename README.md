# Filepack

Framework-agnostic file upload infrastructure. Filepack gives applications
upload routes, auth hooks, direct-to-storage uploads, file records, and
provider adapters without forcing one framework or storage vendor. Large files
can resume at durable provider-native multipart part boundaries.

Project documents:

- [Summary](./docs/SUMMARY.md)
- [MVP](./docs/MVP.md)
- [Architecture](./docs/ARCHITECTURE.md)
- [API reference](./docs/API_REFERENCE.md)
- [Object storage setup](./docs/OBJECT_STORAGE.md)
- [Record stores and schema](./docs/RECORD_STORES.md)
- [Operations](./docs/OPERATIONS.md)
- [Migrations](./docs/MIGRATIONS.md)
- [Adapter authoring](./docs/ADAPTER_AUTHORING.md)
- [Release process](./docs/RELEASE.md)
- [Errors and recovery](./docs/ERRORS.md)
- [Contributing](./CONTRIBUTING.md)

## Workspace

pnpm workspace managed with Turborepo:

- `apps/docs` — documentation site
- `apps/web` — playground application
- `packages/core` — framework-neutral lifecycle, handler, and adapter contracts
- `packages/client` — headless typed browser upload orchestration
- `packages/adapter-memory` — development and test record persistence
- `packages/adapter-drizzle` — transactional PostgreSQL record persistence
- `packages/storage-local` — development-only local object storage
- `packages/storage-s3` — AWS S3 and Cloudflare R2 object storage
- `packages/eslint-config` — shared ESLint configuration
- `packages/typescript-config` — shared TypeScript configuration

## Commands

```sh
pnpm install
pnpm build
pnpm lint
pnpm typecheck
pnpm format:check
pnpm test
pnpm package:check
pnpm release:dry-run
```

Run one workspace:

```sh
pnpm --filter filepack-playground dev
pnpm --filter filepack-docs dev
```

## Package boundaries

```text
@filepack/core                 # lifecycle, Web handler, multipart server foundation
@filepack/client               # typed browser upload, progress, pause, and resume
@filepack/storage-s3           # AWS S3 and Cloudflare R2
@filepack/storage-local        # development-only local storage
@filepack/adapter-memory       # development and test records
@filepack/adapter-drizzle      # transactional PostgreSQL records
```

Multipart is enabled when the configured storage adapter supports it. Defaults
are a 100 MiB threshold, 8 MiB preferred parts, and a 24-hour attempt. Set
`multipart: false` on `createFilepack` to force single PUT. The caller must
provide the original browser file again after reload; Filepack persists
completed-part receipts, not browser bytes.

Filepack core remains independent. Chatpack owns its optional `chatpack/file`
integration. Filepack retains the versioned attachment-reference design in
[`docs/CHATPACK.md`](./docs/CHATPACK.md).

## Browser upload

```ts
import { createFilepackClient } from "@filepack/client";
import type { AppFilepackRouter } from "./filepack-server.js";

const client = createFilepackClient<AppFilepackRouter>({
  basePath: "/api/filepack",
});

const task = client.upload({
  route: "messageAttachment",
  input: { conversationId: "conversation-1" },
  files: [selectedFile],
  onProgress: ({ transferredBytes, confirmedBytes }) => {
    console.log(transferredBytes, confirmedBytes);
  },
});

const results = await task.result;
```

The same call handles local handler targets, S3, and R2. See
[`@filepack/client`](./packages/client/README.md) for pause, cancellation, and
multipart reload recovery.
