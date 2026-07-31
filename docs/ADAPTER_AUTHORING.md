# Adapter authoring

Choose one boundary. Record adapters implement `FileRecordStore`. Object
adapters implement `ObjectStorage` and may add its multipart capability. Never
combine storage bytes and file records in one core contract.

## Required shape

- Export a named factory and named public types.
- Accept host-owned clients or configuration.
- Keep credentials and provider session IDs on the server.
- Preserve stable Filepack errors at the core boundary.
- Make completion, termination, sealing, deletion, and cleanup retry-safe.
- Do not create buckets or migrate host databases at runtime.

Use every shared case from `@filepack/core/testing`:

```ts
import { objectStorageContract } from "@filepack/core/testing";

for (const contractCase of objectStorageContract({
  delivery: "direct",
  createStorage: () => yourAdapter(),
  upload: executeRealUpload,
  download: executeRealDownload,
})) {
  test(contractCase.name, contractCase.run);
}
```

Record adapters use `fileRecordStoreContract`. Multipart object adapters also
use `multipartObjectStorageContract`. Add provider-native integration evidence
for real signing, transactions, races, CORS, and failure responses. A fixture
that imitates a provider is useful unit evidence, not provider certification.

Run build, tests, lint, typecheck, formatting, and `pnpm package:check` before
requesting review. See [ADAPTERS.md](./ADAPTERS.md) for full invariants.
