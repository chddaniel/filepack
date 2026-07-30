import type {
  ActiveUploadAttempt,
  FileRecordStore,
  PendingFileRecord,
} from "@filepack/core";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  drizzleAdapter,
  filepackRecordsSchema,
  migrationStatements,
} from "../src/index.js";

const databaseUrl = process.env.FILEPACK_POSTGRES_URL;
const describePostgres =
  databaseUrl === undefined ? describe.skip : describe.sequential;

describePostgres("native PostgreSQL concurrency", () => {
  const firstClient = postgres(databaseUrl ?? "postgres://unused", { max: 1 });
  const secondClient = postgres(databaseUrl ?? "postgres://unused", { max: 1 });
  const firstDb = drizzle(firstClient, { schema: filepackRecordsSchema });
  const secondDb = drizzle(secondClient, { schema: filepackRecordsSchema });
  const firstStore = drizzleAdapter(firstDb);
  const secondStore = drizzleAdapter(secondDb);

  beforeAll(async () => {
    for (const statement of migrationStatements) {
      await firstDb.execute(sql.raw(statement));
    }
  });

  beforeEach(async () => {
    await firstDb.execute(
      sql.raw(
        `TRUNCATE TABLE "filepack_upload_parts", "filepack_object_cleanup", "filepack_upload_attempts", "filepack_files"`,
      ),
    );
  });

  afterAll(async () => {
    await Promise.all([firstClient.end(), secondClient.end()]);
  });

  it("lets only one independent connection claim a live cleanup lease", async () => {
    const pair = makePair("native-cleanup");
    await firstStore.createPending(pair);
    await firstStore.terminateAttempt({
      attemptId: pair.attempt.id,
      ownerId: pair.attempt.ownerId,
      status: "failed",
      terminatedAt: "2026-01-01T00:01:00.000Z",
    });

    const [firstClaims, secondClaims] = await Promise.all([
      firstStore.claimObjectCleanup({
        now: "2026-01-01T00:02:00.000Z",
        leaseExpiresAt: "2026-01-01T00:03:00.000Z",
        limit: 1,
      }),
      secondStore.claimObjectCleanup({
        now: "2026-01-01T00:02:00.000Z",
        leaseExpiresAt: "2026-01-01T00:03:00.000Z",
        limit: 1,
      }),
    ]);

    expect(firstClaims.length + secondClaims.length).toBe(1);
  });

  it("creates a linked pair atomically across independent connections", async () => {
    const pair = makePair("native-create");
    const results = await Promise.allSettled([
      firstStore.createPending(pair),
      secondStore.createPending(pair),
    ]);

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    await expect(
      firstStore.getActiveAttemptForTransfer({ attemptId: pair.attempt.id }),
    ).resolves.toMatchObject({ fileId: pair.file.id });
    await complete(firstStore, pair);
  });

  it("lets only one independent expiry worker terminate an attempt", async () => {
    const pair = makePair("native-expiry");
    await firstStore.createPending(pair);
    const counts = await Promise.all([
      firstStore.claimExpiredAttempts({
        now: "2026-01-01T00:16:00.000Z",
        leaseExpiresAt: "2026-01-01T00:17:00.000Z",
        limit: 1,
      }),
      secondStore.claimExpiredAttempts({
        now: "2026-01-01T00:16:00.000Z",
        leaseExpiresAt: "2026-01-01T00:17:00.000Z",
        limit: 1,
      }),
    ]);

    expect(counts[0].length + counts[1].length).toBe(1);
    await expect(
      firstStore.getAttemptForCompletion({
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
      }),
    ).resolves.toMatchObject({ state: "terminal", status: "expired" });
  });

  it("converges concurrent deletion to one cleanup enqueue", async () => {
    const pair = makePair("native-delete");
    await firstStore.createPending(pair);
    await complete(firstStore, pair);
    const deleted = await Promise.all([
      firstStore.markReadyFileDeleted({
        fileId: pair.file.id,
        deletedAt: "2026-01-01T00:02:00.000Z",
      }),
      secondStore.markReadyFileDeleted({
        fileId: pair.file.id,
        deletedAt: "2026-01-01T00:02:00.000Z",
      }),
    ]);

    expect(deleted).toEqual([
      expect.objectContaining({
        file: expect.objectContaining({ status: "deleted" }),
        cleanup: expect.objectContaining({
          objectKey: pair.attempt.objectKey,
          deleteAfter: pair.attempt.deleteAfter,
        }),
      }),
      expect.objectContaining({
        file: expect.objectContaining({ status: "deleted" }),
        cleanup: expect.objectContaining({
          objectKey: pair.attempt.objectKey,
          deleteAfter: pair.attempt.deleteAfter,
        }),
      }),
    ]);
    await expect(
      firstStore.getReadyFile({ fileId: pair.file.id }),
    ).resolves.toBeNull();
    await expect(
      cleanupRows(firstClient, pair.attempt.objectKey),
    ).resolves.toEqual([{ reason: "file_deleted" }]);
  });

  it("serializes completion and abort across independent connections", async () => {
    const pair = makePair("native-transition");
    await firstStore.createPending(pair);
    const [completion, abort] = await Promise.all([
      complete(firstStore, pair),
      secondStore.terminateAttempt({
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
        status: "aborted",
        terminatedAt: "2026-01-01T00:01:00.000Z",
      }),
    ]);
    const final = await firstStore.getAttemptForCompletion({
      attemptId: pair.attempt.id,
      ownerId: pair.attempt.ownerId,
    });

    expect(["completed", "terminal"]).toContain(final?.state);
    if (final?.state === "completed") {
      expect(completion?.state).toBe("completed");
      expect(abort?.state).toBe("completed");
    } else {
      expect(final).toMatchObject({ state: "terminal", status: "aborted" });
      expect(completion).toMatchObject({
        state: "terminal",
        status: "aborted",
      });
      expect(abort).toMatchObject({ state: "terminated", status: "aborted" });
    }
  });

  it("converges concurrent completion retries on one ready file", async () => {
    const pair = makePair("native-completion-retry");
    await firstStore.createPending(pair);
    const [first, second] = await Promise.all([
      complete(firstStore, pair),
      complete(secondStore, pair),
    ]);

    expect(first?.state).toBe("completed");
    expect(second).toEqual(first);
    await expect(
      firstStore.getAttemptForCompletion({
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
      }),
    ).resolves.toEqual(first);
  });

  it("converges completion and expiry across independent workers", async () => {
    const pair = makePair("native-completion-expiry");
    await firstStore.createPending(pair);
    const [completion, expiredCount] = await Promise.all([
      complete(firstStore, pair),
      secondStore.claimExpiredAttempts({
        now: "2026-01-01T00:16:00.000Z",
        leaseExpiresAt: "2026-01-01T00:17:00.000Z",
        limit: 1,
      }),
    ]);
    const final = await firstStore.getAttemptForCompletion({
      attemptId: pair.attempt.id,
      ownerId: pair.attempt.ownerId,
    });

    if (final?.state === "completed") {
      expect(completion).toEqual(final);
      expect(expiredCount).toHaveLength(0);
    } else {
      expect(final).toMatchObject({ state: "terminal", status: "expired" });
      expect(completion).toEqual(final);
      expect(expiredCount).toHaveLength(1);
    }
  });

  it("reclaims expired cleanup leases and rejects stale acknowledgments", async () => {
    const pair = makePair("native-cleanup-reclaim");
    await firstStore.createPending(pair);
    await firstStore.terminateAttempt({
      attemptId: pair.attempt.id,
      ownerId: pair.attempt.ownerId,
      status: "failed",
      terminatedAt: "2026-01-01T00:01:00.000Z",
    });
    const [firstClaim] = await firstStore.claimObjectCleanup({
      now: "2026-01-01T00:02:00.000Z",
      leaseExpiresAt: "2026-01-01T00:03:00.000Z",
      limit: 1,
    });
    const [reclaimed] = await secondStore.claimObjectCleanup({
      now: "2026-01-01T00:04:00.000Z",
      leaseExpiresAt: "2026-01-01T00:05:00.000Z",
      limit: 1,
    });

    expect(firstClaim).toBeDefined();
    expect(reclaimed).toBeDefined();
    expect(reclaimed?.claimId).not.toBe(firstClaim?.claimId);
    await expect(
      firstStore.completeObjectCleanup({
        claimId: firstClaim?.claimId ?? "missing-first-claim",
        completedAt: "2026-01-01T00:04:30.000Z",
      }),
    ).resolves.toBe(false);
    await expect(
      firstStore.deferObjectCleanup({
        claimId: firstClaim?.claimId ?? "missing-first-claim",
        deferredAt: "2026-01-01T00:04:30.000Z",
      }),
    ).resolves.toBe(false);
    await expect(
      secondStore.deferObjectCleanup({
        claimId: reclaimed?.claimId ?? "missing-reclaimed-claim",
        deferredAt: "2026-01-01T00:04:30.000Z",
      }),
    ).resolves.toBe(true);
    await expect(
      firstStore.claimObjectCleanup({
        now: "2026-01-02T00:00:00.000Z",
        leaseExpiresAt: "2026-01-02T00:01:00.000Z",
        limit: 1,
      }),
    ).resolves.toEqual([]);
    const [due] = await secondStore.claimObjectCleanup({
      now: "2026-01-08T00:16:00.000Z",
      leaseExpiresAt: "2026-01-08T00:17:00.000Z",
      limit: 1,
    });
    expect(due).toMatchObject({
      objectKey: pair.attempt.objectKey,
      sealedAt: "2026-01-01T00:04:30.000Z",
    });
  });

  it("serializes multipart session and receipt races across connections", async () => {
    const base = makePair("native-multipart");
    const pair = {
      file: base.file,
      attempt: {
        ...base.attempt,
        transferKind: "multipart" as const,
        partSize: 5 * 1024 * 1024,
        partCount: 2,
        completedParts: [],
      },
    };
    await firstStore.createPending(pair);
    const [left, right] = await Promise.all([
      firstStore.attachMultipartSession({
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
        sessionId: "native-left",
      }),
      secondStore.attachMultipartSession({
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
        sessionId: "native-right",
      }),
    ]);
    expect(left?.state).toBe("active");
    expect(right?.state).toBe("active");
    if (left?.state !== "active" || right?.state !== "active") {
      throw new Error("expected active multipart attempts");
    }
    expect(left.attempt).toMatchObject(right.attempt);
    const receipts = await Promise.all([
      firstStore.recordMultipartParts({
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
        parts: [{ partNumber: 1, etag: '"same"' }],
      }),
      secondStore.recordMultipartParts({
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
        parts: [{ partNumber: 1, etag: '"same"' }],
      }),
    ]);
    expect(receipts).toHaveLength(2);
    const final = await firstStore.getAttemptForCompletion({
      attemptId: pair.attempt.id,
      ownerId: pair.attempt.ownerId,
    });
    expect(final).toMatchObject({
      state: "active",
      attempt: { completedParts: [{ partNumber: 1, etag: '"same"' }] },
    });
  });
});

function makePair(suffix: string): {
  readonly file: PendingFileRecord;
  readonly attempt: ActiveUploadAttempt;
} {
  const file: PendingFileRecord = {
    id: `file-${suffix}`,
    ownerId: "owner-native",
    route: "files",
    status: "pending",
    name: `${suffix}.txt`,
    declaredContentType: "text/plain",
    declaredSize: 1,
    routeMetadata: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return {
    file,
    attempt: {
      id: `attempt-${suffix}`,
      fileId: file.id,
      ownerId: file.ownerId,
      status: "active",
      transferKind: "single",
      objectKey: `objects/${suffix}`,
      expectedContentType: "text/plain",
      expectedSize: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:15:00.000Z",
      deleteAfter: "2026-01-08T00:15:00.000Z",
    },
  };
}

function complete(
  store: FileRecordStore,
  pair: { readonly attempt: ActiveUploadAttempt },
) {
  return store.completeAttempt({
    attemptId: pair.attempt.id,
    ownerId: pair.attempt.ownerId,
    object: {
      objectKey: pair.attempt.objectKey,
      contentType: pair.attempt.expectedContentType,
      size: pair.attempt.expectedSize,
    },
    completedAt: "2026-01-01T00:01:00.000Z",
  });
}

async function cleanupRows(
  client: ReturnType<typeof postgres>,
  objectKey: string,
): Promise<readonly { readonly reason: string }[]> {
  return client<{ reason: string }[]>`
    SELECT reason
    FROM filepack_object_cleanup
    WHERE object_key = ${objectKey}
  `;
}
