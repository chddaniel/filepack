# Operations

Filepack maintenance runs in the trusted host process. No maintenance method is
exposed through the Web handler.

## Required workers

Run these methods from one or more scheduled workers:

```ts
await filepack.reapExpiredUploads({ limit: 100 });
await filepack.runObjectCleanup({ limit: 100, leaseSeconds: 60 });

let cursor: string | undefined;
do {
  const page = await filepack.reconcileReadyFiles({ cursor, limit: 100 });
  reportMissingFiles(page.missingFileIds);
  cursor = page.nextCursor;
} while (cursor !== undefined);
```

`reapExpiredUploads` terminalizes stale attempts and starts object settlement.
`runObjectCleanup` claims durable leases, seals keys, waits for `deleteAfter`,
then deletes and acknowledges them. Reconciliation only reports ready records
whose objects are missing. The host decides alerting and repair policy.

Use short intervals relative to upload expiry. Keep worker retries bounded.
Alert on repeated cleanup failures, missing ready objects, database errors, and
storage authorization errors. Provider multipart lifecycle rules are a backup,
not a replacement for these workers.

## Recovery

- A failed worker can retry. Leases expire and become claimable again.
- Never manually mark a pending record ready. Completion must inspect storage.
- Do not delete cleanup rows before object settlement finishes.
- Back up the host database before migrations. Storage and records must be
  restored to a mutually consistent point.
- Local storage and the memory record store are development tools. Do not use
  them as a production recovery design.
