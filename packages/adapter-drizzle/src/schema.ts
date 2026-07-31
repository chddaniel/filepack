import type { JsonValue } from "@filepack/core";
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/** Fixed Filepack file-record table for the Drizzle PostgreSQL adapter. */
export const filepackFiles = pgTable(
  "filepack_files",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    route: text("route").notNull(),
    status: text("status")
      .$type<
        "pending" | "ready" | "failed" | "aborted" | "expired" | "deleted"
      >()
      .notNull(),
    name: text("name").notNull(),
    declaredContentType: text("declared_content_type").notNull(),
    declaredSize: bigint("declared_size", { mode: "number" }).notNull(),
    contentType: text("content_type"),
    size: bigint("size", { mode: "number" }),
    routeMetadata: jsonb("route_metadata").$type<JsonValue>().notNull(),
    objectKey: text("object_key"),
    createdAt: timestamp("created_at", {
      mode: "string",
      withTimezone: true,
    }).notNull(),
    updatedAt: timestamp("updated_at", {
      mode: "string",
      withTimezone: true,
    }).notNull(),
    readyAt: timestamp("ready_at", { mode: "string", withTimezone: true }),
    terminatedAt: timestamp("terminated_at", {
      mode: "string",
      withTimezone: true,
    }),
    deletedAt: timestamp("deleted_at", {
      mode: "string",
      withTimezone: true,
    }),
  },
  (table) => [
    check(
      "filepack_files_status_check",
      sql`${table.status} IN ('pending', 'ready', 'failed', 'aborted', 'expired', 'deleted')`,
    ),
    check(
      "filepack_files_declared_size_check",
      sql`${table.declaredSize} >= 0`,
    ),
    check(
      "filepack_files_size_check",
      sql`${table.size} IS NULL OR ${table.size} >= 0`,
    ),
    check(
      "filepack_files_lifecycle_check",
      sql`(
        (${table.status} = 'pending' AND ${table.contentType} IS NULL AND ${table.size} IS NULL AND ${table.objectKey} IS NULL AND ${table.readyAt} IS NULL AND ${table.terminatedAt} IS NULL AND ${table.deletedAt} IS NULL)
        OR (${table.status} = 'ready' AND ${table.contentType} IS NOT NULL AND ${table.size} IS NOT NULL AND ${table.objectKey} IS NOT NULL AND ${table.readyAt} IS NOT NULL AND ${table.terminatedAt} IS NULL AND ${table.deletedAt} IS NULL)
        OR (${table.status} IN ('failed', 'aborted', 'expired') AND ${table.contentType} IS NULL AND ${table.size} IS NULL AND ${table.objectKey} IS NULL AND ${table.readyAt} IS NULL AND ${table.terminatedAt} IS NOT NULL AND ${table.deletedAt} IS NULL)
        OR (${table.status} = 'deleted' AND ${table.contentType} IS NOT NULL AND ${table.size} IS NOT NULL AND ${table.objectKey} IS NOT NULL AND ${table.readyAt} IS NOT NULL AND ${table.terminatedAt} IS NULL AND ${table.deletedAt} IS NOT NULL)
      )`,
    ),
    index("filepack_files_owner_ready_idx").on(
      table.ownerId,
      table.readyAt,
      table.id,
    ),
    index("filepack_files_ready_idx").on(table.readyAt, table.id),
    uniqueIndex("filepack_files_object_key_idx").on(table.objectKey),
  ],
);

/** Fixed Filepack upload-attempt table for the Drizzle PostgreSQL adapter. */
export const filepackUploadAttempts = pgTable(
  "filepack_upload_attempts",
  {
    id: text("id").primaryKey(),
    fileId: text("file_id").notNull(),
    ownerId: text("owner_id").notNull(),
    status: text("status")
      .$type<"active" | "completed" | "failed" | "aborted" | "expired">()
      .notNull(),
    objectKey: text("object_key").notNull(),
    expectedContentType: text("expected_content_type").notNull(),
    expectedSize: bigint("expected_size", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", {
      mode: "string",
      withTimezone: true,
    }).notNull(),
    expiresAt: timestamp("expires_at", {
      mode: "string",
      withTimezone: true,
    }).notNull(),
    deleteAfter: timestamp("delete_after", {
      mode: "string",
      withTimezone: true,
    }).notNull(),
    transferKind: text("transfer_kind")
      .$type<"single" | "multipart">()
      .notNull()
      .default("single"),
    multipartSessionId: text("multipart_session_id"),
    partSize: bigint("part_size", { mode: "number" }),
    partCount: bigint("part_count", { mode: "number" }),
  },
  (table) => [
    foreignKey({
      name: "filepack_upload_attempts_file_fk",
      columns: [table.fileId],
      foreignColumns: [filepackFiles.id],
    }).onDelete("cascade"),
    check(
      "filepack_upload_attempts_status_check",
      sql`${table.status} IN ('active', 'completed', 'failed', 'aborted', 'expired')`,
    ),
    check(
      "filepack_upload_attempts_expected_size_check",
      sql`${table.expectedSize} >= 0`,
    ),
    check(
      "filepack_upload_attempts_transfer_check",
      sql`(
        (${table.transferKind} = 'single' AND ${table.multipartSessionId} IS NULL AND ${table.partSize} IS NULL AND ${table.partCount} IS NULL)
        OR (${table.transferKind} = 'multipart' AND ${table.partSize} BETWEEN 5242880 AND 5368709120 AND ${table.partCount} BETWEEN 1 AND 10000)
      )`,
    ),
    uniqueIndex("filepack_upload_attempts_file_idx").on(table.fileId),
    uniqueIndex("filepack_upload_attempts_object_key_idx").on(table.objectKey),
    index("filepack_upload_attempts_expiry_idx").on(
      table.status,
      table.expiresAt,
      table.id,
    ),
  ],
);

/** Durable completed multipart part receipts. */
export const filepackUploadParts = pgTable(
  "filepack_upload_parts",
  {
    attemptId: text("attempt_id").notNull(),
    partNumber: bigint("part_number", { mode: "number" }).notNull(),
    etag: text("etag").notNull(),
    createdAt: timestamp("created_at", {
      mode: "string",
      withTimezone: true,
    }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "filepack_upload_parts_pk",
      columns: [table.attemptId, table.partNumber],
    }),
    foreignKey({
      name: "filepack_upload_parts_attempt_fk",
      columns: [table.attemptId],
      foreignColumns: [filepackUploadAttempts.id],
    }).onDelete("cascade"),
    check(
      "filepack_upload_parts_number_check",
      sql`${table.partNumber} BETWEEN 1 AND 10000`,
    ),
    check(
      "filepack_upload_parts_etag_check",
      sql`char_length(${table.etag}) BETWEEN 1 AND 1024`,
    ),
  ],
);

/** Fixed durable object-cleanup table for the Drizzle PostgreSQL adapter. */
export const filepackObjectCleanup = pgTable(
  "filepack_object_cleanup",
  {
    objectKey: text("object_key").primaryKey(),
    reason: text("reason")
      .$type<
        "upload_failed" | "upload_aborted" | "upload_expired" | "file_deleted"
      >()
      .notNull(),
    claimId: text("claim_id").unique("filepack_object_cleanup_claim_id_key"),
    leaseExpiresAt: timestamp("lease_expires_at", {
      mode: "string",
      withTimezone: true,
    }),
    deleteAfter: timestamp("delete_after", {
      mode: "string",
      withTimezone: true,
    }).notNull(),
    sealedAt: timestamp("sealed_at", {
      mode: "string",
      withTimezone: true,
    }),
    multipartSessionId: text("multipart_session_id"),
    createdAt: timestamp("created_at", {
      mode: "string",
      withTimezone: true,
    }).notNull(),
  },
  (table) => [
    check(
      "filepack_object_cleanup_reason_check",
      sql`${table.reason} IN ('upload_failed', 'upload_aborted', 'upload_expired', 'file_deleted')`,
    ),
    check(
      "filepack_object_cleanup_lease_check",
      sql`(${table.claimId} IS NULL) = (${table.leaseExpiresAt} IS NULL)`,
    ),
    index("filepack_object_cleanup_claim_idx").on(
      table.sealedAt,
      table.deleteAfter,
      table.leaseExpiresAt,
      table.createdAt,
      table.objectKey,
    ),
  ],
);

/** Drizzle schema object passed when constructing a compatible PostgreSQL DB. */
export const filepackRecordsSchema = {
  filepackFiles,
  filepackUploadAttempts,
  filepackUploadParts,
  filepackObjectCleanup,
};
