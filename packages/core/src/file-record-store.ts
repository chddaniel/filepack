import type {
  ActiveUploadAttempt,
  AttemptForCompletion,
  DeletedFileRecord,
  FileId,
  IsoTimestamp,
  ObjectKey,
  PendingFileRecord,
  ReadyFileRecord,
  TerminalAttemptStatus,
  UploadAttemptId,
} from "./domain.js";

/** Leased durable work item for deleting an object that may exist. */
export interface ObjectCleanupClaim {
  /** Opaque identifier for this specific lease generation. */
  readonly claimId: string;
  /** Server-generated key of the object to delete. */
  readonly objectKey: ObjectKey;
  /** Lifecycle transition that enqueued cleanup. */
  readonly reason:
    | "upload_failed"
    | "upload_aborted"
    | "upload_expired"
    | "file_deleted";
  /** Timestamp after which another worker may reclaim the job. */
  readonly leaseExpiresAt: IsoTimestamp;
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
      }
    | null
  >;

  /** Atomically terminates an attempt and enqueues durable object cleanup. */
  terminateAttempt(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
    readonly status: "failed" | "aborted";
    readonly terminatedAt: IsoTimestamp;
  }): Promise<
    | {
        readonly state: "terminated";
        readonly status: TerminalAttemptStatus;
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
  }): Promise<DeletedFileRecord | null>;

  /** Atomically expires active attempts and enqueues object cleanup. */
  claimExpiredAttempts(input: {
    readonly now: IsoTimestamp;
    readonly limit: number;
  }): Promise<number>;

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

  /** Traverses all ready records for trusted reconciliation. */
  listReadyFilesForReconciliation(input: {
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<ReadyFilePage>;
}
