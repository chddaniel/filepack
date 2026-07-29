# @filepack/storage-local

Development-only local disk implementation of Filepack's `ObjectStorage`.

```ts
import { localAdapter } from "@filepack/storage-local";

const storage = localAdapter({
  directory: "/absolute/path/to/.filepack-objects",
});
```

The directory is required and must be absolute. Object bytes and their MIME
metadata persist in private adapter files. Temporary upload and download
capabilities are opaque, expiring, and process-local. Restarting the process
invalidates existing capabilities without removing completed objects.

Trusted terminal sealing atomically replaces the exact hashed object path with
a zero-byte marker. It never follows a symlink at the destination path.
Same-key publication, sealing, and deletion share process-wide coordination
across adapter instances for the resolved directory. Streaming stays outside
the lock; publication rechecks both coordination generation and capability
expiry before the create-only filesystem operation.

Use one application process in local development. This adapter does not
provide a persistent multi-process capability registry and is not intended for
production storage.
