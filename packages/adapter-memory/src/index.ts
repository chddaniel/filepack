/**
 * `@filepack/adapter-memory` — in-memory FileRecordStore adapter.
 *
 * This zero-setup adapter is the reference implementation for authors building
 * a Filepack persistence adapter. Data is lost when the process exits.
 *
 * @module
 */

import type {
  ActiveUploadAttempt,
  AttemptForCompletion,
  DeletedFileRecord,
  FileId,
  FileRecord,
  FileRecordStore,
  IsoTimestamp,
  ObjectCleanupClaim,
  ObjectKey,
  PendingFileRecord,
  ReadyFilePage,
  ReadyFileRecord,
  TerminalAttemptStatus,
  UploadAttemptId,
} from "@filepack/core";

interface StoredAttempt {
  readonly attempt: ActiveUploadAttempt;
  status: "active" | "completed" | TerminalAttemptStatus;
}

interface CleanupJob {
  readonly objectKey: ObjectKey;
  readonly reason: ObjectCleanupClaim["reason"];
  claimId?: string;
  leaseExpiresAt?: IsoTimestamp;
}

interface ReadyCursor {
  readonly readyAt: IsoTimestamp;
  readonly id: FileId;
}

class MemoryAdapter implements FileRecordStore {
  private readonly records = new Map<FileId, FileRecord>();
  private readonly attempts = new Map<UploadAttemptId, StoredAttempt>();
  private readonly cleanup = new Map<ObjectKey, CleanupJob>();
  private claimSequence = 0;

  async createPending(input: {
    readonly file: PendingFileRecord;
    readonly attempt: ActiveUploadAttempt;
  }): Promise<void> {
    if (
      input.file.id !== input.attempt.fileId ||
      input.file.ownerId !== input.attempt.ownerId ||
      this.records.has(input.file.id) ||
      this.attempts.has(input.attempt.id) ||
      [...this.attempts.values()].some(
        ({ attempt }) => attempt.fileId === input.file.id,
      ) ||
      [...this.attempts.values()].some(
        ({ attempt }) => attempt.objectKey === input.attempt.objectKey,
      )
    ) {
      throw new Error("Invalid or duplicate pending file and attempt pair.");
    }

    this.records.set(input.file.id, clone(input.file));
    this.attempts.set(input.attempt.id, {
      attempt: clone(input.attempt),
      status: "active",
    });
  }

  async getAttemptForCompletion(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
  }): Promise<AttemptForCompletion> {
    const stored = this.attempts.get(input.attemptId);
    if (stored === undefined || stored.attempt.ownerId !== input.ownerId) {
      return null;
    }
    if (stored.status === "active") {
      return { state: "active", attempt: clone(stored.attempt) };
    }
    if (stored.status === "completed") {
      return { state: "completed", file: this.completedFile(stored) };
    }
    return { state: "terminal", status: stored.status };
  }

  async getActiveAttemptForTransfer(input: {
    readonly attemptId: UploadAttemptId;
  }): Promise<ActiveUploadAttempt | null> {
    const stored = this.attempts.get(input.attemptId);
    return stored?.status === "active" ? clone(stored.attempt) : null;
  }

  async completeAttempt(input: {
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
    | { readonly state: "terminal"; readonly status: TerminalAttemptStatus }
    | null
  > {
    const stored = this.attempts.get(input.attemptId);
    if (stored === undefined || stored.attempt.ownerId !== input.ownerId) {
      return null;
    }
    if (stored.status === "completed") {
      return { state: "completed", file: this.completedFile(stored) };
    }
    if (stored.status !== "active") {
      return { state: "terminal", status: stored.status };
    }
    if (compareTime(stored.attempt.expiresAt, input.completedAt) <= 0) {
      this.terminateActive(stored, "expired", input.completedAt);
      return { state: "terminal", status: "expired" };
    }
    if (!objectMatchesAttempt(stored.attempt, input.object)) {
      throw new Error("Verified object does not match the active attempt.");
    }

    const pending = this.records.get(stored.attempt.fileId);
    if (pending?.status !== "pending") {
      throw new Error("Active attempt has no pending file record.");
    }
    const ready: ReadyFileRecord = {
      id: pending.id,
      ownerId: pending.ownerId,
      route: pending.route,
      status: "ready",
      name: pending.name,
      contentType: input.object.contentType,
      size: input.object.size,
      routeMetadata: clone(pending.routeMetadata),
      objectKey: input.object.objectKey,
      createdAt: pending.createdAt,
      updatedAt: input.completedAt,
      readyAt: input.completedAt,
    };
    this.records.set(ready.id, ready);
    stored.status = "completed";
    return { state: "completed", file: clone(ready) };
  }

  async terminateAttempt(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
    readonly status: "failed" | "aborted";
    readonly terminatedAt: IsoTimestamp;
  }): Promise<
    | { readonly state: "terminated"; readonly status: TerminalAttemptStatus }
    | { readonly state: "completed"; readonly file: ReadyFileRecord }
    | null
  > {
    const stored = this.attempts.get(input.attemptId);
    if (stored === undefined || stored.attempt.ownerId !== input.ownerId) {
      return null;
    }
    if (stored.status === "completed") {
      return { state: "completed", file: this.completedFile(stored) };
    }
    if (stored.status !== "active") {
      return { state: "terminated", status: stored.status };
    }
    this.terminateActive(stored, input.status, input.terminatedAt);
    return { state: "terminated", status: input.status };
  }

  async getReadyFile(input: {
    readonly fileId: FileId;
  }): Promise<ReadyFileRecord | null> {
    const file = this.records.get(input.fileId);
    return file?.status === "ready" ? clone(file) : null;
  }

  async listReadyFilesByOwner(input: {
    readonly ownerId: string;
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<ReadyFilePage> {
    return pageReadyFiles(
      [...this.records.values()].filter(
        (file): file is ReadyFileRecord =>
          file.status === "ready" && file.ownerId === input.ownerId,
      ),
      input.cursor,
      input.limit,
    );
  }

  async markReadyFileDeleted(input: {
    readonly fileId: FileId;
    readonly deletedAt: IsoTimestamp;
  }): Promise<DeletedFileRecord | null> {
    const file = this.records.get(input.fileId);
    if (file?.status !== "ready") {
      return null;
    }
    const deleted: DeletedFileRecord = {
      ...file,
      routeMetadata: clone(file.routeMetadata),
      status: "deleted",
      updatedAt: input.deletedAt,
      deletedAt: input.deletedAt,
    };
    this.records.set(file.id, deleted);
    this.enqueueCleanup(file.objectKey, "file_deleted");
    return clone(deleted);
  }

  async claimExpiredAttempts(input: {
    readonly now: IsoTimestamp;
    readonly limit: number;
  }): Promise<number> {
    validateLimit(input.limit);
    let count = 0;
    for (const stored of this.attempts.values()) {
      if (count === input.limit) {
        break;
      }
      if (
        stored.status === "active" &&
        compareTime(stored.attempt.expiresAt, input.now) <= 0
      ) {
        this.terminateActive(stored, "expired", input.now);
        count += 1;
      }
    }
    return count;
  }

  async claimObjectCleanup(input: {
    readonly now: IsoTimestamp;
    readonly leaseExpiresAt: IsoTimestamp;
    readonly limit: number;
  }): Promise<readonly ObjectCleanupClaim[]> {
    validateLimit(input.limit);
    const claims: ObjectCleanupClaim[] = [];
    for (const job of this.cleanup.values()) {
      if (claims.length === input.limit) {
        break;
      }
      if (
        job.leaseExpiresAt !== undefined &&
        compareTime(job.leaseExpiresAt, input.now) > 0
      ) {
        continue;
      }
      this.claimSequence += 1;
      job.claimId = `cleanup-claim-${this.claimSequence}`;
      job.leaseExpiresAt = input.leaseExpiresAt;
      claims.push({
        claimId: job.claimId,
        objectKey: job.objectKey,
        reason: job.reason,
        leaseExpiresAt: job.leaseExpiresAt,
      });
    }
    return clone(claims);
  }

  async completeObjectCleanup(input: {
    readonly claimId: string;
    readonly completedAt: IsoTimestamp;
  }): Promise<boolean> {
    for (const [objectKey, job] of this.cleanup) {
      if (
        job.claimId === input.claimId &&
        job.leaseExpiresAt !== undefined &&
        compareTime(job.leaseExpiresAt, input.completedAt) > 0
      ) {
        this.cleanup.delete(objectKey);
        return true;
      }
    }
    return false;
  }

  async listReadyFilesForReconciliation(input: {
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<ReadyFilePage> {
    return pageReadyFiles(
      [...this.records.values()].filter(
        (file): file is ReadyFileRecord => file.status === "ready",
      ),
      input.cursor,
      input.limit,
    );
  }

  private completedFile(stored: StoredAttempt): ReadyFileRecord {
    const file = this.records.get(stored.attempt.fileId);
    if (file?.status !== "ready") {
      throw new Error("Completed attempt has no ready file record.");
    }
    return clone(file);
  }

  private terminateActive(
    stored: StoredAttempt,
    status: TerminalAttemptStatus,
    terminatedAt: IsoTimestamp,
  ): void {
    const file = this.records.get(stored.attempt.fileId);
    if (file?.status !== "pending") {
      throw new Error("Active attempt has no pending file record.");
    }
    this.records.set(file.id, {
      ...file,
      routeMetadata: clone(file.routeMetadata),
      status,
      updatedAt: terminatedAt,
      terminatedAt,
    });
    stored.status = status;
    this.enqueueCleanup(
      stored.attempt.objectKey,
      status === "aborted"
        ? "upload_aborted"
        : status === "expired"
          ? "upload_expired"
          : "upload_failed",
    );
  }

  private enqueueCleanup(
    objectKey: ObjectKey,
    reason: ObjectCleanupClaim["reason"],
  ): void {
    if (!this.cleanup.has(objectKey)) {
      this.cleanup.set(objectKey, { objectKey, reason });
    }
  }
}

/**
 * Creates an isolated in-memory FileRecordStore adapter.
 *
 * @example
 * ```ts
 * import { memoryAdapter } from "@filepack/adapter-memory";
 *
 * const records = memoryAdapter();
 * ```
 */
export function memoryAdapter(): FileRecordStore {
  return new MemoryAdapter();
}

function pageReadyFiles(
  files: readonly ReadyFileRecord[],
  encodedCursor: string | undefined,
  limit: number,
): ReadyFilePage {
  validateLimit(limit);
  const cursor =
    encodedCursor === undefined ? undefined : decodeCursor(encodedCursor);
  const ordered = [...files]
    .sort(compareReadyFiles)
    .filter((file) => cursor === undefined || isAfterCursor(file, cursor));
  const page = ordered.slice(0, limit).map((file) => clone(file));
  const last = page.at(-1);
  return {
    files: page,
    ...(ordered.length > page.length && last !== undefined
      ? { nextCursor: encodeCursor(last) }
      : {}),
  };
}

function compareReadyFiles(
  left: ReadyFileRecord,
  right: ReadyFileRecord,
): number {
  return (
    left.readyAt.localeCompare(right.readyAt) || left.id.localeCompare(right.id)
  );
}

function isAfterCursor(file: ReadyFileRecord, cursor: ReadyCursor): boolean {
  return (
    file.readyAt > cursor.readyAt ||
    (file.readyAt === cursor.readyAt && file.id > cursor.id)
  );
}

function encodeCursor(file: ReadyFileRecord): string {
  return encodeURIComponent(`${file.readyAt}\n${file.id}`);
}

function decodeCursor(cursor: string): ReadyCursor {
  let decoded: string;
  try {
    decoded = decodeURIComponent(cursor);
  } catch {
    throw new Error("Invalid ready-file cursor.");
  }
  const separator = decoded.indexOf("\n");
  if (separator <= 0 || separator === decoded.length - 1) {
    throw new Error("Invalid ready-file cursor.");
  }
  return {
    readyAt: decoded.slice(0, separator),
    id: decoded.slice(separator + 1),
  };
}

function validateLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("Record-store limit must be a positive safe integer.");
  }
}

function objectMatchesAttempt(
  attempt: ActiveUploadAttempt,
  object: {
    readonly objectKey: ObjectKey;
    readonly contentType: string;
    readonly size: number;
  },
): boolean {
  return (
    attempt.objectKey === object.objectKey &&
    attempt.expectedContentType === object.contentType &&
    attempt.expectedSize === object.size
  );
}

function compareTime(left: IsoTimestamp, right: IsoTimestamp): number {
  return Date.parse(left) - Date.parse(right);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}
