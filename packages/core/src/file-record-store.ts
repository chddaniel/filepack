import type {
  ActiveUploadAttempt,
  AttemptForCompletion,
  DeletedFileRecord,
  FileId,
  IsoTimestamp,
  MultipartPartReceipt,
  ObjectCleanupTarget,
  ObjectKey,
  PendingFileRecord,
  ReadyFileRecord,
  TerminalAttemptStatus,
  UploadAttemptId,
} from "./domain.js";

/** Leased durable work item for sealing or deleting one object key. */
export interface ObjectCleanupClaim extends ObjectCleanupTarget {
  /** Opaque identifier for this specific lease generation. */
  readonly claimId: string;
  /** Timestamp after which another worker may reclaim the job. */
  readonly leaseExpiresAt: IsoTimestamp;
  /** Time when an earlier claim durably settled the marker, when present. */
  readonly sealedAt?: IsoTimestamp;
}

/** Cursor page of ready records returned by a record store. */
export interface ReadyFilePage {
  /** Ready records in adapter-defined stable cursor order. */
  readonly files: readonly ReadyFileRecord[];
  /** Opaque cursor for the next page, when more records exist. */
  readonly nextCursor?: string;
}

/**
 * Semantic atomic persistence boundary for file records and upload attempts.
 *
 * Adapter authors can implement this interface directly. Export a named
 * factory returning `FileRecordStore`, use `@filepack/adapter-memory` as the
 * reference implementation, and verify behavior with
 * `fileRecordStoreContract` from `@filepack/core/testing`.
 */
export interface FileRecordStore {
  /** Atomically creates one linked pending record and active attempt. */
  createPending(input: {
    readonly file: PendingFileRecord;
    readonly attempt: ActiveUploadAttempt;
  }): Promise<void>;

  /** Resolves owner-scoped active, completed, or terminal attempt state. */
  getAttemptForCompletion(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
  }): Promise<AttemptForCompletion>;

  /** Returns an attempt only while same-origin transfer remains active. */
  getActiveAttemptForTransfer(input: {
    readonly attemptId: UploadAttemptId;
  }): Promise<ActiveUploadAttempt | null>;

  /** Attaches one candidate multipart session with compare-and-set semantics. */
  attachMultipartSession(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
    readonly sessionId: string;
  }): Promise<AttemptForCompletion>;

  /** Atomically records idempotent completed-part receipts. */
  recordMultipartParts(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
    readonly parts: readonly MultipartPartReceipt[];
  }): Promise<AttemptForCompletion>;

  /** Atomically completes an active attempt or resolves its winning state. */
  completeAttempt(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
    readonly object: {
      readonly objectKey: ObjectKey;
      readonly contentType: string;
      readonly size: number;
    };
    readonly completedAt: IsoTimestamp;
  }): Promise<
    | { readonly state: "completed"; readonly file: ReadyFileRecord }
    | {
        readonly state: "terminal";
        readonly status: TerminalAttemptStatus;
        readonly cleanup: ObjectCleanupTarget;
      }
    | null
  >;

  /** Atomically terminates an attempt and enqueues durable object cleanup. */
  terminateAttempt(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
    readonly status: TerminalAttemptStatus;
    readonly terminatedAt: IsoTimestamp;
  }): Promise<
    | {
        readonly state: "terminated";
        readonly status: TerminalAttemptStatus;
        readonly cleanup: ObjectCleanupTarget;
      }
    | { readonly state: "completed"; readonly file: ReadyFileRecord }
    | null
  >;

  /** Returns a ready record by stable file identifier. */
  getReadyFile(input: {
    readonly fileId: FileId;
  }): Promise<ReadyFileRecord | null>;

  /** Lists ready records physically scoped to one owner. */
  listReadyFilesByOwner(input: {
    readonly ownerId: string;
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<ReadyFilePage>;

  /** Atomically tombstones a ready record and enqueues object cleanup. */
  markReadyFileDeleted(input: {
    readonly fileId: FileId;
    readonly deletedAt: IsoTimestamp;
  }): Promise<{
    readonly file: DeletedFileRecord;
    readonly cleanup: ObjectCleanupTarget;
  } | null>;

  /** Atomically expires active attempts and leases their cleanup work. */
  claimExpiredAttempts(input: {
    readonly now: IsoTimestamp;
    readonly leaseExpiresAt: IsoTimestamp;
    readonly limit: number;
  }): Promise<readonly ObjectCleanupClaim[]>;

  /** Leases reclaimable object-cleanup jobs to one worker. */
  claimObjectCleanup(input: {
    readonly now: IsoTimestamp;
    readonly leaseExpiresAt: IsoTimestamp;
    readonly limit: number;
  }): Promise<readonly ObjectCleanupClaim[]>;

  /** Acknowledges a matching live cleanup lease. */
  completeObjectCleanup(input: {
    readonly claimId: string;
    readonly completedAt: IsoTimestamp;
  }): Promise<boolean>;

  /** Durably records a sealed marker and releases its matching live lease. */
  deferObjectCleanup(input: {
    readonly claimId: string;
    readonly deferredAt: IsoTimestamp;
  }): Promise<boolean>;

  /** Traverses all ready records for trusted reconciliation. */
  listReadyFilesForReconciliation(input: {
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<ReadyFilePage>;
}
