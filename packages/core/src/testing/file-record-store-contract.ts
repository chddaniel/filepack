import type {
  ActiveUploadAttempt,
  PendingFileRecord,
  ReadyFileRecord,
} from "../domain.js";
import type { FileRecordStore } from "../file-record-store.js";
import { assertContract, type AdapterContractCase } from "./contract-case.js";

const createdAt = "2026-01-01T00:00:00.000Z";
const expiresAt = "2026-01-01T00:15:00.000Z";

/** Configuration accepted by {@link fileRecordStoreContract}. */
export interface FileRecordStoreContractOptions {
  /** Creates a fresh isolated record store for each contract case. */
  readonly createStore: () => FileRecordStore;
}

/**
 * Creates runner-neutral semantic FileRecordStore contract cases, including
 * lifecycle races, owner isolation, cleanup leases, and cursor traversal.
 */
export function fileRecordStoreContract(
  options: FileRecordStoreContractOptions,
): readonly AdapterContractCase[] {
  return [
    linkedPendingCase(options),
    duplicateCreateCase(options),
    completionCase(options),
    terminationCase(options),
    completionAbortRaceCase(options),
    completionExpiryRaceCase(options),
    deleteRaceCase(options),
    cleanupLeaseCase(options),
    paginationCase(options),
    multipartSessionCase(options),
    multipartReceiptCase(options),
  ];
}

function multipartSessionCase(
  options: FileRecordStoreContractOptions,
): AdapterContractCase {
  return {
    name: "multipart session attachment has one durable race winner",
    async run() {
      const store = options.createStore();
      const pair = makeMultipartPair("multipart-session", "owner-1");
      await store.createPending(pair);
      const [left, right] = await Promise.all([
        store.attachMultipartSession({
          attemptId: pair.attempt.id,
          ownerId: pair.attempt.ownerId,
          sessionId: "session-left",
        }),
        store.attachMultipartSession({
          attemptId: pair.attempt.id,
          ownerId: pair.attempt.ownerId,
          sessionId: "session-right",
        }),
      ]);
      assertContract(
        left?.state === "active" && right?.state === "active",
        "session race participants must observe an active attempt",
      );
      assertContract(
        left.attempt.transferKind === "multipart" &&
          right.attempt.transferKind === "multipart" &&
          left.attempt.multipartSessionId === right.attempt.multipartSessionId,
        "session race must converge on one provider session",
      );
      const terminated = await store.terminateAttempt({
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
        status: "aborted",
        terminatedAt: "2026-01-01T00:01:00.000Z",
      });
      assertContract(
        terminated?.state === "terminated" &&
          terminated.cleanup.multipartSessionId ===
            left.attempt.multipartSessionId,
        "terminal cleanup must retain the winning multipart session",
      );
    },
  };
}

function multipartReceiptCase(
  options: FileRecordStoreContractOptions,
): AdapterContractCase {
  return {
    name: "multipart receipts are durable, idempotent, ordered, and conflicting",
    async run() {
      const store = options.createStore();
      const pair = makeMultipartPair("multipart-receipts", "owner-1");
      await store.createPending(pair);
      await store.attachMultipartSession({
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
        sessionId: "session-receipts",
      });
      const input = {
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
        parts: [
          { partNumber: 2, etag: '"etag-2"' },
          { partNumber: 1, etag: '"etag-1"' },
        ],
      } as const;
      await store.recordMultipartParts(input);
      const repeated = await store.recordMultipartParts(input);
      assertContract(
        repeated?.state === "active" &&
          repeated.attempt.transferKind === "multipart" &&
          repeated.attempt.completedParts.length === 2 &&
          repeated.attempt.completedParts[0]?.partNumber === 1 &&
          repeated.attempt.completedParts[1]?.partNumber === 2,
        "receipt retry must preserve one ordered receipt per part",
      );
      await assertRejects(
        store.recordMultipartParts({
          ...input,
          parts: [{ partNumber: 1, etag: '"different"' }],
        }),
        "same part with another ETag must conflict",
      );
    },
  };
}

function linkedPendingCase(
  options: FileRecordStoreContractOptions,
): AdapterContractCase {
  return {
    name: "pending creation links owner-scoped active attempt",
    async run() {
      const store = options.createStore();
      const pair = makePair("linked", "owner-1");
      await store.createPending(pair);
      const active = await store.getActiveAttemptForTransfer({
        attemptId: pair.attempt.id,
      });
      assertContract(
        active?.fileId === pair.file.id && active.ownerId === pair.file.ownerId,
        "active transfer lookup must return the linked attempt",
      );
      assertContract(
        (await store.getAttemptForCompletion({
          attemptId: pair.attempt.id,
          ownerId: "owner-2",
        })) === null,
        "wrong-owner completion lookup must be indistinguishable from unknown",
      );
    },
  };
}

function duplicateCreateCase(
  options: FileRecordStoreContractOptions,
): AdapterContractCase {
  return {
    name: "duplicate pending identity has exactly one winner",
    async run() {
      const store = options.createStore();
      const pair = makePair("duplicate", "owner-1");
      const results = await Promise.allSettled([
        store.createPending(pair),
        store.createPending(pair),
      ]);
      assertContract(
        results.filter((result) => result.status === "fulfilled").length === 1,
        "concurrent duplicate creation must have exactly one winner",
      );
      assertContract(
        results.filter((result) => result.status === "rejected").length === 1,
        "concurrent duplicate creation must reject the loser",
      );
    },
  };
}

function completionCase(
  options: FileRecordStoreContractOptions,
): AdapterContractCase {
  return {
    name: "completion is owner-scoped, object-bound, atomic, and idempotent",
    async run() {
      const store = options.createStore();
      const pair = makePair("complete", "owner-1");
      await store.createPending(pair);
      const input = completionInput(pair);

      assertContract(
        (await store.completeAttempt({ ...input, ownerId: "owner-2" })) ===
          null,
        "wrong-owner completion must return null",
      );
      let wrongKeyRejected = false;
      try {
        await store.completeAttempt({
          ...input,
          object: { ...input.object, objectKey: "objects/wrong" },
        });
      } catch {
        wrongKeyRejected = true;
      }
      assertContract(
        wrongKeyRejected,
        "completion must reject a wrong object key",
      );
      assertContract(
        (await store.getActiveAttemptForTransfer({
          attemptId: pair.attempt.id,
        })) !== null,
        "wrong object key must not terminate or complete the attempt",
      );

      const [first, second] = await Promise.all([
        store.completeAttempt(input),
        store.completeAttempt(input),
      ]);
      assertCompletedFile(first, pair.file.id);
      assertCompletedFile(second, pair.file.id);
      assertContract(
        JSON.stringify(first) === JSON.stringify(second),
        "completion retries must return the same ready file",
      );
      assertContract(
        (await store.getActiveAttemptForTransfer({
          attemptId: pair.attempt.id,
        })) === null,
        "completed attempts must not remain active for transfer",
      );
    },
  };
}

function terminationCase(
  options: FileRecordStoreContractOptions,
): AdapterContractCase {
  return {
    name: "termination is idempotent and enqueues one cleanup job",
    async run() {
      const store = options.createStore();
      const pair = makePair("terminate", "owner-1");
      await store.createPending(pair);
      const input = {
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
        status: "aborted",
        terminatedAt: "2026-01-01T00:01:00.000Z",
      } as const;
      assertContract(
        (await store.terminateAttempt({ ...input, ownerId: "owner-2" })) ===
          null,
        "wrong-owner termination must return null",
      );
      const first = await store.terminateAttempt(input);
      const second = await store.terminateAttempt(input);
      assertContract(
        first?.state === "terminated" && first.status === "aborted",
        "first abort must terminate the attempt",
      );
      assertContract(
        second?.state === "terminated" && second.status === "aborted",
        "abort retry must preserve the terminal state",
      );
      const claims = await store.claimObjectCleanup({
        now: "2026-01-01T00:02:00.000Z",
        leaseExpiresAt: "2026-01-01T00:03:00.000Z",
        limit: 10,
      });
      assertContract(
        claims.length === 1 &&
          claims[0]?.objectKey === pair.attempt.objectKey &&
          claims[0].reason === "upload_aborted" &&
          claims[0].deleteAfter === pair.attempt.deleteAfter,
        "termination must enqueue exactly one reasoned cleanup job",
      );
    },
  };
}

function completionAbortRaceCase(
  options: FileRecordStoreContractOptions,
): AdapterContractCase {
  return {
    name: "completion and abort races converge on one terminal outcome",
    async run() {
      await verifyCompletionAbortRace(options.createStore(), false);
      await verifyCompletionAbortRace(options.createStore(), true);
    },
  };
}

async function verifyCompletionAbortRace(
  store: FileRecordStore,
  abortFirst: boolean,
): Promise<void> {
  const pair = makePair(`abort-race-${abortFirst}`, "owner-1");
  await store.createPending(pair);
  const complete = () => store.completeAttempt(completionInput(pair));
  const abort = () =>
    store.terminateAttempt({
      attemptId: pair.attempt.id,
      ownerId: pair.attempt.ownerId,
      status: "aborted",
      terminatedAt: "2026-01-01T00:01:00.000Z",
    });
  const [first, second] = abortFirst
    ? await Promise.all([abort(), complete()])
    : await Promise.all([complete(), abort()]);
  const final = await store.getAttemptForCompletion({
    attemptId: pair.attempt.id,
    ownerId: pair.attempt.ownerId,
  });

  if (final?.state === "completed") {
    assertContract(
      first?.state === "completed" && second?.state === "completed",
      "a completed final state must be returned consistently to both race participants",
    );
    return;
  }
  assertContract(
    final?.state === "terminal" && final.status === "aborted",
    "abort race loser must observe the same completed or aborted outcome",
  );
  assertContract(
    first !== null &&
      first.state !== "completed" &&
      first.status === "aborted" &&
      second !== null &&
      second.state !== "completed" &&
      second.status === "aborted",
    "an aborted final state must be returned consistently to both race participants",
  );
}

function completionExpiryRaceCase(
  options: FileRecordStoreContractOptions,
): AdapterContractCase {
  return {
    name: "completion and expiry races cannot revive terminal attempts",
    async run() {
      await verifyCompletionExpiryRace(options.createStore(), false);
      await verifyCompletionExpiryRace(options.createStore(), true);
    },
  };
}

async function verifyCompletionExpiryRace(
  store: FileRecordStore,
  expiryFirst: boolean,
): Promise<void> {
  const pair = makePair(`expiry-race-${expiryFirst}`, "owner-1");
  await store.createPending(pair);
  const complete = () => store.completeAttempt(completionInput(pair));
  const expire = () =>
    store.claimExpiredAttempts({
      now: "2026-01-01T00:16:00.000Z",
      leaseExpiresAt: "2026-01-01T00:17:00.000Z",
      limit: 1,
    });
  let completion: Awaited<ReturnType<typeof complete>>;
  let expiredCount: number;
  if (expiryFirst) {
    const [count, result] = await Promise.all([expire(), complete()]);
    expiredCount = count.length;
    completion = result;
  } else {
    const [result, count] = await Promise.all([complete(), expire()]);
    completion = result;
    expiredCount = count.length;
  }
  const final = await store.getAttemptForCompletion({
    attemptId: pair.attempt.id,
    ownerId: pair.attempt.ownerId,
  });
  assertContract(
    final?.state === "completed" ||
      (final?.state === "terminal" && final.status === "expired"),
    "completion/expiry race must converge on completed or expired",
  );
  if (final.state === "completed") {
    assertContract(
      completion?.state === "completed" && expiredCount === 0,
      "completed expiry race must return the ready file and expire no attempt",
    );
  } else {
    assertContract(
      completion?.state === "terminal" &&
        completion.status === "expired" &&
        expiredCount === 1,
      "expired race must return terminal expiry and claim one attempt",
    );
  }
  assertContract(
    (await store.getActiveAttemptForTransfer({
      attemptId: pair.attempt.id,
    })) === null,
    "completion/expiry race must leave no active transfer",
  );
}

function deleteRaceCase(
  options: FileRecordStoreContractOptions,
): AdapterContractCase {
  return {
    name: "concurrent deletion creates one tombstone and one cleanup job",
    async run() {
      const store = options.createStore();
      const pair = makePair("delete-race", "owner-1");
      await store.createPending(pair);
      await store.completeAttempt(completionInput(pair));
      const results = await Promise.all([
        store.markReadyFileDeleted({
          fileId: pair.file.id,
          deletedAt: "2026-01-01T00:02:00.000Z",
        }),
        store.markReadyFileDeleted({
          fileId: pair.file.id,
          deletedAt: "2026-01-01T00:02:00.000Z",
        }),
      ]);
      assertContract(
        results.every(
          (result) =>
            result?.file.status === "deleted" &&
            result.cleanup.objectKey === pair.attempt.objectKey &&
            result.cleanup.reason === "file_deleted" &&
            result.cleanup.deleteAfter === pair.attempt.deleteAfter,
        ),
        "concurrent deletion must converge on the deleted state",
      );
      assertContract(
        (await store.getReadyFile({ fileId: pair.file.id })) === null,
        "deleted files must no longer be ready",
      );
      const claims = await store.claimObjectCleanup({
        now: "2026-01-01T00:03:00.000Z",
        leaseExpiresAt: "2026-01-01T00:04:00.000Z",
        limit: 10,
      });
      assertContract(
        claims.length === 1 && claims[0]?.reason === "file_deleted",
        "concurrent deletion must enqueue one cleanup job",
      );
      const claim = claims[0];
      assertContract(
        claim !== undefined &&
          (await store.deferObjectCleanup({
            claimId: claim.claimId,
            deferredAt: "2026-01-01T00:03:30.000Z",
          })),
        "deleted-file cleanup must defer before settlement",
      );
      const due = await store.claimObjectCleanup({
        now: "2026-01-08T00:16:00.000Z",
        leaseExpiresAt: "2026-01-08T00:17:00.000Z",
        limit: 10,
      });
      assertContract(
        due[0] !== undefined &&
          (await store.completeObjectCleanup({
            claimId: due[0].claimId,
            completedAt: "2026-01-08T00:16:30.000Z",
          })),
        "deleted-file cleanup must acknowledge after settlement",
      );
      const repeated = await store.markReadyFileDeleted({
        fileId: pair.file.id,
        deletedAt: "2026-01-08T00:17:00.000Z",
      });
      assertContract(
        repeated?.cleanup.deleteAfter === pair.attempt.deleteAfter,
        "repeated deletion must return the persisted cleanup target",
      );
      assertContract(
        (
          await store.claimObjectCleanup({
            now: "2026-01-08T00:18:00.000Z",
            leaseExpiresAt: "2026-01-08T00:19:00.000Z",
            limit: 10,
          })
        ).length === 1,
        "repeated deletion must restore missing cleanup work",
      );
    },
  };
}

function cleanupLeaseCase(
  options: FileRecordStoreContractOptions,
): AdapterContractCase {
  return {
    name: "cleanup claims are exclusive, reclaimable, and generation-bound",
    async run() {
      const store = options.createStore();
      const pair = makePair("cleanup-lease", "owner-1");
      await store.createPending(pair);
      await store.terminateAttempt({
        attemptId: pair.attempt.id,
        ownerId: pair.attempt.ownerId,
        status: "failed",
        terminatedAt: "2026-01-01T00:01:00.000Z",
      });
      const [firstWorker, secondWorker] = await Promise.all([
        store.claimObjectCleanup({
          now: "2026-01-01T00:02:00.000Z",
          leaseExpiresAt: "2026-01-01T00:03:00.000Z",
          limit: 1,
        }),
        store.claimObjectCleanup({
          now: "2026-01-01T00:02:00.000Z",
          leaseExpiresAt: "2026-01-01T00:03:00.000Z",
          limit: 1,
        }),
      ]);
      assertContract(
        firstWorker.length + secondWorker.length === 1,
        "only one worker may hold a live cleanup claim",
      );
      const firstClaim = firstWorker[0] ?? secondWorker[0];
      assertContract(
        firstClaim !== undefined,
        "one cleanup claim must be issued",
      );

      const reclaimed = await store.claimObjectCleanup({
        now: "2026-01-01T00:04:00.000Z",
        leaseExpiresAt: "2026-01-01T00:05:00.000Z",
        limit: 1,
      });
      const secondClaim = reclaimed[0];
      assertContract(
        secondClaim !== undefined && secondClaim.claimId !== firstClaim.claimId,
        "expired cleanup work must receive a new claim generation",
      );
      assertContract(
        !(await store.completeObjectCleanup({
          claimId: firstClaim.claimId,
          completedAt: "2026-01-01T00:04:30.000Z",
        })),
        "stale cleanup acknowledgment must fail",
      );
      assertContract(
        !(await store.deferObjectCleanup({
          claimId: firstClaim.claimId,
          deferredAt: "2026-01-01T00:04:30.000Z",
        })),
        "stale cleanup deferral must fail",
      );
      assertContract(
        await store.deferObjectCleanup({
          claimId: secondClaim.claimId,
          deferredAt: "2026-01-01T00:04:30.000Z",
        }),
        "live cleanup deferral must succeed",
      );
      assertContract(
        (
          await store.claimObjectCleanup({
            now: "2026-01-02T00:00:00.000Z",
            leaseExpiresAt: "2026-01-02T00:01:00.000Z",
            limit: 1,
          })
        ).length === 0,
        "sealed cleanup must stay deferred until settlement",
      );
      const due = await store.claimObjectCleanup({
        now: "2026-01-08T00:16:00.000Z",
        leaseExpiresAt: "2026-01-08T00:17:00.000Z",
        limit: 1,
      });
      assertContract(
        due[0]?.sealedAt === "2026-01-01T00:04:30.000Z",
        "settled cleanup must retain its sealed generation state",
      );
      assertContract(
        due[0] !== undefined &&
          (await store.completeObjectCleanup({
            claimId: due[0].claimId,
            completedAt: "2026-01-08T00:16:30.000Z",
          })),
        "due cleanup acknowledgment must succeed",
      );
    },
  };
}

function paginationCase(
  options: FileRecordStoreContractOptions,
): AdapterContractCase {
  return {
    name: "owner and reconciliation cursors page without overlap",
    async run() {
      const store = options.createStore();
      for (const suffix of ["page-a", "page-b", "page-c"]) {
        const pair = makePair(suffix, "owner-1");
        await store.createPending(pair);
        await store.completeAttempt(completionInput(pair));
      }
      const foreign = makePair("page-foreign", "owner-2");
      await store.createPending(foreign);
      await store.completeAttempt(completionInput(foreign));

      const first = await store.listReadyFilesByOwner({
        ownerId: "owner-1",
        limit: 2,
      });
      assertContract(
        first.files.length === 2 && first.nextCursor !== undefined,
        "first owner page must return a cursor when more files exist",
      );
      const second = await store.listReadyFilesByOwner({
        ownerId: "owner-1",
        cursor: first.nextCursor,
        limit: 2,
      });
      assertContract(
        second.files.length === 1,
        "second owner page must contain remainder",
      );
      assertContract(
        !first.files.some((file) =>
          second.files.some((next) => next.id === file.id),
        ),
        "owner pages must not overlap",
      );
      assertContract(
        [...first.files, ...second.files].every(
          (file) => file.ownerId === "owner-1",
        ),
        "owner pagination must never include foreign records",
      );

      const reconciliation = await store.listReadyFilesForReconciliation({
        limit: 10,
      });
      assertContract(
        reconciliation.files.length === 4,
        "maintenance traversal must include ready files across owners",
      );
    },
  };
}

function completionInput(pair: { readonly attempt: ActiveUploadAttempt }): {
  readonly attemptId: string;
  readonly ownerId: string;
  readonly object: {
    readonly objectKey: string;
    readonly contentType: string;
    readonly size: number;
  };
  readonly completedAt: string;
} {
  return {
    attemptId: pair.attempt.id,
    ownerId: pair.attempt.ownerId,
    object: {
      objectKey: pair.attempt.objectKey,
      contentType: "text/plain",
      size: 1,
    },
    completedAt: "2026-01-01T00:01:00.000Z",
  };
}

function assertCompletedFile(
  result:
    | { readonly state: "completed"; readonly file: ReadyFileRecord }
    | {
        readonly state: "terminal";
        readonly status: "failed" | "aborted" | "expired";
      }
    | null,
  fileId: string,
): asserts result is {
  readonly state: "completed";
  readonly file: ReadyFileRecord;
} {
  assertContract(
    result?.state === "completed" && result.file.id === fileId,
    "completion must return the linked ready file",
  );
}

function makePair(
  suffix: string,
  ownerId: string,
): { readonly file: PendingFileRecord; readonly attempt: ActiveUploadAttempt } {
  const file: PendingFileRecord = {
    id: `file-${suffix}`,
    ownerId,
    route: "files",
    status: "pending",
    name: `${suffix}.txt`,
    declaredContentType: "text/plain",
    declaredSize: 1,
    routeMetadata: null,
    createdAt,
    updatedAt: createdAt,
  };
  return {
    file,
    attempt: {
      id: `attempt-${suffix}`,
      fileId: file.id,
      ownerId,
      status: "active",
      transferKind: "single",
      objectKey: `objects/${suffix}`,
      expectedContentType: "text/plain",
      expectedSize: 1,
      createdAt,
      expiresAt,
      deleteAfter: "2026-01-08T00:15:00.000Z",
    },
  };
}

function makeMultipartPair(
  suffix: string,
  ownerId: string,
): {
  readonly file: PendingFileRecord;
  readonly attempt: ActiveUploadAttempt;
} {
  const pair = makePair(suffix, ownerId);
  return {
    file: pair.file,
    attempt: {
      ...pair.attempt,
      transferKind: "multipart",
      partSize: 5 * 1024 * 1024,
      partCount: 2,
      completedParts: [],
    },
  };
}

async function assertRejects(
  operation: Promise<unknown>,
  message: string,
): Promise<void> {
  try {
    await operation;
  } catch {
    return;
  }
  throw new Error(`Adapter contract violation: ${message}`);
}
