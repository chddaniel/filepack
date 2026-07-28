import type {
  ActiveUploadAttempt,
  AttemptForCompletion,
  DeletedFileRecord,
  FileId,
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
import { and, asc, eq, gt, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core/session";

import {
  filepackFiles,
  filepackObjectCleanup,
  filepackRecordsSchema,
  filepackUploadAttempts,
} from "./schema.js";

type FileRow = typeof filepackFiles.$inferSelect;
type AttemptRow = typeof filepackUploadAttempts.$inferSelect;
type CleanupReason = ObjectCleanupClaim["reason"];

/**
 * Transaction-capable Drizzle PostgreSQL database configured with
 * {@link filepackRecordsSchema}.
 */
export type DrizzlePgDatabase<
  TQueryResult extends PgQueryResultHKT = PgQueryResultHKT,
> = PgDatabase<TQueryResult, typeof filepackRecordsSchema>;

type DrizzlePgTransaction<TQueryResult extends PgQueryResultHKT> = Parameters<
  Parameters<DrizzlePgDatabase<TQueryResult>["transaction"]>[0]
>[0];

class DrizzleAdapter<
  TQueryResult extends PgQueryResultHKT,
> implements FileRecordStore {
  constructor(private readonly db: DrizzlePgDatabase<TQueryResult>) {}

  async createPending(input: {
    readonly file: PendingFileRecord;
    readonly attempt: ActiveUploadAttempt;
  }): Promise<void> {
    if (
      input.file.id !== input.attempt.fileId ||
      input.file.ownerId !== input.attempt.ownerId
    ) {
      throw new Error("Invalid pending file and attempt pair.");
    }
    await this.db.transaction(async (tx) => {
      await tx.insert(filepackFiles).values({
        id: input.file.id,
        ownerId: input.file.ownerId,
        route: input.file.route,
        status: "pending",
        name: input.file.name,
        declaredContentType: input.file.declaredContentType,
        declaredSize: input.file.declaredSize,
        routeMetadata:
          input.file.routeMetadata === null
            ? sql`'null'::jsonb`
            : input.file.routeMetadata,
        createdAt: input.file.createdAt,
        updatedAt: input.file.updatedAt,
      });
      await tx.insert(filepackUploadAttempts).values({
        id: input.attempt.id,
        fileId: input.attempt.fileId,
        ownerId: input.attempt.ownerId,
        status: "active",
        objectKey: input.attempt.objectKey,
        expectedContentType: input.attempt.expectedContentType,
        expectedSize: input.attempt.expectedSize,
        createdAt: input.attempt.createdAt,
        expiresAt: input.attempt.expiresAt,
      });
    });
  }

  async getAttemptForCompletion(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
  }): Promise<AttemptForCompletion> {
    const attempt = await this.findAttempt(
      and(
        eq(filepackUploadAttempts.id, input.attemptId),
        eq(filepackUploadAttempts.ownerId, input.ownerId),
      ),
    );
    if (attempt === undefined) {
      return null;
    }
    if (attempt.status === "active") {
      return { state: "active", attempt: toActiveAttempt(attempt) };
    }
    if (attempt.status === "completed") {
      return {
        state: "completed",
        file: await this.requireReadyFile(attempt.fileId),
      };
    }
    return { state: "terminal", status: attempt.status };
  }

  async getActiveAttemptForTransfer(input: {
    readonly attemptId: UploadAttemptId;
  }): Promise<ActiveUploadAttempt | null> {
    const attempt = await this.findAttempt(
      and(
        eq(filepackUploadAttempts.id, input.attemptId),
        eq(filepackUploadAttempts.status, "active"),
      ),
    );
    return attempt === undefined ? null : toActiveAttempt(attempt);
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
    return this.db.transaction(async (tx) => {
      const [attempt] = await tx
        .select()
        .from(filepackUploadAttempts)
        .where(eq(filepackUploadAttempts.id, input.attemptId))
        .limit(1)
        .for("update");
      if (attempt === undefined || attempt.ownerId !== input.ownerId) {
        return null;
      }
      if (attempt.status === "completed") {
        return {
          state: "completed" as const,
          file: await requireReadyFile(tx, attempt.fileId),
        };
      }
      if (attempt.status !== "active") {
        return { state: "terminal" as const, status: attempt.status };
      }
      if (
        Date.parse(toIso(attempt.expiresAt)) <= Date.parse(input.completedAt)
      ) {
        await terminateActive(
          tx,
          attempt,
          "expired",
          input.completedAt,
          "upload_expired",
        );
        return { state: "terminal" as const, status: "expired" as const };
      }
      if (!objectMatchesAttempt(attempt, input.object)) {
        throw new Error("Verified object does not match the active attempt.");
      }

      const [file] = await tx
        .update(filepackFiles)
        .set({
          status: "ready",
          contentType: input.object.contentType,
          size: input.object.size,
          objectKey: input.object.objectKey,
          updatedAt: input.completedAt,
          readyAt: input.completedAt,
        })
        .where(
          and(
            eq(filepackFiles.id, attempt.fileId),
            eq(filepackFiles.status, "pending"),
          ),
        )
        .returning();
      if (file === undefined) {
        throw new Error("Active attempt has no pending file record.");
      }
      await tx
        .update(filepackUploadAttempts)
        .set({ status: "completed" })
        .where(eq(filepackUploadAttempts.id, attempt.id));
      return { state: "completed" as const, file: toReadyFile(file) };
    });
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
    return this.db.transaction(async (tx) => {
      const [attempt] = await tx
        .select()
        .from(filepackUploadAttempts)
        .where(eq(filepackUploadAttempts.id, input.attemptId))
        .limit(1)
        .for("update");
      if (attempt === undefined || attempt.ownerId !== input.ownerId) {
        return null;
      }
      if (attempt.status === "completed") {
        return {
          state: "completed" as const,
          file: await requireReadyFile(tx, attempt.fileId),
        };
      }
      if (attempt.status !== "active") {
        return { state: "terminated" as const, status: attempt.status };
      }
      await terminateActive(
        tx,
        attempt,
        input.status,
        input.terminatedAt,
        input.status === "aborted" ? "upload_aborted" : "upload_failed",
      );
      return { state: "terminated" as const, status: input.status };
    });
  }

  async getReadyFile(input: {
    readonly fileId: FileId;
  }): Promise<ReadyFileRecord | null> {
    const [file] = await this.db
      .select()
      .from(filepackFiles)
      .where(
        and(
          eq(filepackFiles.id, input.fileId),
          eq(filepackFiles.status, "ready"),
        ),
      )
      .limit(1);
    return file === undefined ? null : toReadyFile(file);
  }

  async listReadyFilesByOwner(input: {
    readonly ownerId: string;
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<ReadyFilePage> {
    validateLimit(input.limit);
    const cursor =
      input.cursor === undefined ? undefined : decodeCursor(input.cursor);
    const rows = await this.db
      .select()
      .from(filepackFiles)
      .where(
        and(
          eq(filepackFiles.status, "ready"),
          eq(filepackFiles.ownerId, input.ownerId),
          cursorCondition(cursor),
        ),
      )
      .orderBy(asc(filepackFiles.readyAt), asc(filepackFiles.id))
      .limit(input.limit + 1);
    return pageRows(rows, input.limit);
  }

  async markReadyFileDeleted(input: {
    readonly fileId: FileId;
    readonly deletedAt: IsoTimestamp;
  }): Promise<DeletedFileRecord | null> {
    return this.db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(filepackFiles)
        .where(eq(filepackFiles.id, input.fileId))
        .limit(1)
        .for("update");
      if (existing?.status !== "ready") {
        return null;
      }
      const [deleted] = await tx
        .update(filepackFiles)
        .set({
          status: "deleted",
          updatedAt: input.deletedAt,
          deletedAt: input.deletedAt,
        })
        .where(eq(filepackFiles.id, existing.id))
        .returning();
      if (deleted === undefined) {
        throw new Error("Ready file could not be deleted.");
      }
      await enqueueCleanup(
        tx,
        existing.objectKey,
        "file_deleted",
        input.deletedAt,
      );
      return toDeletedFile(deleted);
    });
  }

  async claimExpiredAttempts(input: {
    readonly now: IsoTimestamp;
    readonly limit: number;
  }): Promise<number> {
    validateLimit(input.limit);
    return this.db.transaction(async (tx) => {
      const attempts = await tx
        .select()
        .from(filepackUploadAttempts)
        .where(
          and(
            eq(filepackUploadAttempts.status, "active"),
            lte(filepackUploadAttempts.expiresAt, input.now),
          ),
        )
        .orderBy(
          asc(filepackUploadAttempts.expiresAt),
          asc(filepackUploadAttempts.id),
        )
        .limit(input.limit)
        .for("update", { skipLocked: true });
      for (const attempt of attempts) {
        await terminateActive(
          tx,
          attempt,
          "expired",
          input.now,
          "upload_expired",
        );
      }
      return attempts.length;
    });
  }

  async claimObjectCleanup(input: {
    readonly now: IsoTimestamp;
    readonly leaseExpiresAt: IsoTimestamp;
    readonly limit: number;
  }): Promise<readonly ObjectCleanupClaim[]> {
    validateLimit(input.limit);
    if (Date.parse(input.leaseExpiresAt) <= Date.parse(input.now)) {
      throw new Error("Cleanup lease must expire after claim time.");
    }
    return this.db.transaction(async (tx) => {
      const jobs = await tx
        .select()
        .from(filepackObjectCleanup)
        .where(
          or(
            isNull(filepackObjectCleanup.leaseExpiresAt),
            lte(filepackObjectCleanup.leaseExpiresAt, input.now),
          ),
        )
        .orderBy(
          asc(filepackObjectCleanup.createdAt),
          asc(filepackObjectCleanup.objectKey),
        )
        .limit(input.limit)
        .for("update", { skipLocked: true });
      const claims: ObjectCleanupClaim[] = [];
      for (const job of jobs) {
        const claimId = crypto.randomUUID();
        await tx
          .update(filepackObjectCleanup)
          .set({ claimId, leaseExpiresAt: input.leaseExpiresAt })
          .where(eq(filepackObjectCleanup.objectKey, job.objectKey));
        claims.push({
          claimId,
          objectKey: job.objectKey,
          reason: job.reason,
          leaseExpiresAt: input.leaseExpiresAt,
        });
      }
      return claims;
    });
  }

  async completeObjectCleanup(input: {
    readonly claimId: string;
    readonly completedAt: IsoTimestamp;
  }): Promise<boolean> {
    const deleted = await this.db
      .delete(filepackObjectCleanup)
      .where(
        and(
          eq(filepackObjectCleanup.claimId, input.claimId),
          gt(filepackObjectCleanup.leaseExpiresAt, input.completedAt),
        ),
      )
      .returning({ objectKey: filepackObjectCleanup.objectKey });
    return deleted.length === 1;
  }

  async listReadyFilesForReconciliation(input: {
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<ReadyFilePage> {
    validateLimit(input.limit);
    const cursor =
      input.cursor === undefined ? undefined : decodeCursor(input.cursor);
    const rows = await this.db
      .select()
      .from(filepackFiles)
      .where(and(eq(filepackFiles.status, "ready"), cursorCondition(cursor)))
      .orderBy(asc(filepackFiles.readyAt), asc(filepackFiles.id))
      .limit(input.limit + 1);
    return pageRows(rows, input.limit);
  }

  private async findAttempt(
    condition: SQL | undefined,
  ): Promise<AttemptRow | undefined> {
    const [attempt] = await this.db
      .select()
      .from(filepackUploadAttempts)
      .where(condition)
      .limit(1);
    return attempt;
  }

  private async requireReadyFile(fileId: FileId): Promise<ReadyFileRecord> {
    return requireReadyFile(this.db, fileId);
  }
}

/**
 * Creates a FileRecordStore adapter over a transaction-capable Drizzle
 * PostgreSQL database.
 *
 * @example
 * ```ts
 * import { drizzleAdapter } from "@filepack/adapter-drizzle";
 *
 * const records = drizzleAdapter(db);
 * ```
 */
export function drizzleAdapter<TQueryResult extends PgQueryResultHKT>(
  db: DrizzlePgDatabase<TQueryResult>,
): FileRecordStore {
  if (typeof db.transaction !== "function") {
    throw new Error("Drizzle PostgreSQL database must support transactions.");
  }
  return new DrizzleAdapter(db);
}

async function terminateActive<TQueryResult extends PgQueryResultHKT>(
  tx: DrizzlePgTransaction<TQueryResult>,
  attempt: AttemptRow,
  status: TerminalAttemptStatus,
  terminatedAt: IsoTimestamp,
  reason: CleanupReason,
): Promise<void> {
  const updatedFiles = await tx
    .update(filepackFiles)
    .set({ status, updatedAt: terminatedAt, terminatedAt })
    .where(
      and(
        eq(filepackFiles.id, attempt.fileId),
        eq(filepackFiles.status, "pending"),
      ),
    )
    .returning({ id: filepackFiles.id });
  if (updatedFiles.length !== 1) {
    throw new Error("Active attempt has no pending file record.");
  }
  await tx
    .update(filepackUploadAttempts)
    .set({ status })
    .where(eq(filepackUploadAttempts.id, attempt.id));
  await enqueueCleanup(tx, attempt.objectKey, reason, terminatedAt);
}

async function enqueueCleanup<TQueryResult extends PgQueryResultHKT>(
  tx: DrizzlePgTransaction<TQueryResult>,
  objectKey: ObjectKey | null,
  reason: CleanupReason,
  createdAt: IsoTimestamp,
): Promise<void> {
  if (objectKey === null) {
    throw new Error("Cleanup transition has no object key.");
  }
  await tx
    .insert(filepackObjectCleanup)
    .values({ objectKey, reason, createdAt })
    .onConflictDoNothing({ target: filepackObjectCleanup.objectKey });
}

async function requireReadyFile<TQueryResult extends PgQueryResultHKT>(
  db: DrizzlePgDatabase<TQueryResult>,
  fileId: FileId,
): Promise<ReadyFileRecord> {
  const [file] = await db
    .select()
    .from(filepackFiles)
    .where(and(eq(filepackFiles.id, fileId), eq(filepackFiles.status, "ready")))
    .limit(1);
  if (file === undefined) {
    throw new Error("Completed attempt has no ready file record.");
  }
  return toReadyFile(file);
}

function toActiveAttempt(row: AttemptRow): ActiveUploadAttempt {
  if (row.status !== "active") {
    throw new Error("Upload attempt is not active.");
  }
  return {
    id: row.id,
    fileId: row.fileId,
    ownerId: row.ownerId,
    status: "active",
    objectKey: row.objectKey,
    expectedContentType: row.expectedContentType,
    expectedSize: row.expectedSize,
    createdAt: toIso(row.createdAt),
    expiresAt: toIso(row.expiresAt),
  };
}

function toReadyFile(row: FileRow): ReadyFileRecord {
  if (
    row.status !== "ready" ||
    row.contentType === null ||
    row.size === null ||
    row.objectKey === null ||
    row.readyAt === null
  ) {
    throw new Error("Database row is not a complete ready file.");
  }
  return {
    id: row.id,
    ownerId: row.ownerId,
    route: row.route,
    status: "ready",
    name: row.name,
    contentType: row.contentType,
    size: row.size,
    routeMetadata: row.routeMetadata,
    objectKey: row.objectKey,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    readyAt: toIso(row.readyAt),
  };
}

function toDeletedFile(row: FileRow): DeletedFileRecord {
  if (
    row.status !== "deleted" ||
    row.contentType === null ||
    row.size === null ||
    row.objectKey === null ||
    row.readyAt === null ||
    row.deletedAt === null
  ) {
    throw new Error("Database row is not a complete deleted file.");
  }
  return {
    id: row.id,
    ownerId: row.ownerId,
    route: row.route,
    status: "deleted",
    name: row.name,
    contentType: row.contentType,
    size: row.size,
    routeMetadata: row.routeMetadata,
    objectKey: row.objectKey,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    readyAt: toIso(row.readyAt),
    deletedAt: toIso(row.deletedAt),
  };
}

function pageRows(rows: readonly FileRow[], limit: number): ReadyFilePage {
  const files = rows.slice(0, limit).map(toReadyFile);
  const last = files.at(-1);
  return {
    files,
    ...(rows.length > limit && last !== undefined
      ? { nextCursor: encodeCursor(last) }
      : {}),
  };
}

function cursorCondition(
  cursor: { readonly readyAt: IsoTimestamp; readonly id: FileId } | undefined,
): SQL | undefined {
  if (cursor === undefined) {
    return undefined;
  }
  return or(
    gt(filepackFiles.readyAt, cursor.readyAt),
    and(
      eq(filepackFiles.readyAt, cursor.readyAt),
      gt(filepackFiles.id, cursor.id),
    ),
  );
}

function encodeCursor(file: ReadyFileRecord): string {
  return encodeURIComponent(`${file.readyAt}\n${file.id}`);
}

function decodeCursor(cursor: string): {
  readonly readyAt: IsoTimestamp;
  readonly id: FileId;
} {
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
  attempt: AttemptRow,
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

function toIso(value: string): IsoTimestamp {
  return new Date(value).toISOString();
}
