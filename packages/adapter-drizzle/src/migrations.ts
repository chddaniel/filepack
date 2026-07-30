/** Ordered PostgreSQL statements hosts apply before using the adapter. */
export const migrationStatements = [
  `CREATE TABLE IF NOT EXISTS "filepack_files" (
    "id" text PRIMARY KEY NOT NULL,
    "owner_id" text NOT NULL,
    "route" text NOT NULL,
    "status" text NOT NULL,
    "name" text NOT NULL,
    "declared_content_type" text NOT NULL,
    "declared_size" bigint NOT NULL,
    "content_type" text,
    "size" bigint,
    "route_metadata" jsonb NOT NULL,
    "object_key" text,
    "created_at" timestamp with time zone NOT NULL,
    "updated_at" timestamp with time zone NOT NULL,
    "ready_at" timestamp with time zone,
    "terminated_at" timestamp with time zone,
    "deleted_at" timestamp with time zone,
    CONSTRAINT "filepack_files_status_check" CHECK ("status" IN ('pending', 'ready', 'failed', 'aborted', 'expired', 'deleted')),
    CONSTRAINT "filepack_files_declared_size_check" CHECK ("declared_size" >= 0),
    CONSTRAINT "filepack_files_size_check" CHECK ("size" IS NULL OR "size" >= 0),
    CONSTRAINT "filepack_files_lifecycle_check" CHECK (
      ("status" = 'pending' AND "content_type" IS NULL AND "size" IS NULL AND "object_key" IS NULL AND "ready_at" IS NULL AND "terminated_at" IS NULL AND "deleted_at" IS NULL)
      OR ("status" = 'ready' AND "content_type" IS NOT NULL AND "size" IS NOT NULL AND "object_key" IS NOT NULL AND "ready_at" IS NOT NULL AND "terminated_at" IS NULL AND "deleted_at" IS NULL)
      OR ("status" IN ('failed', 'aborted', 'expired') AND "content_type" IS NULL AND "size" IS NULL AND "object_key" IS NULL AND "ready_at" IS NULL AND "terminated_at" IS NOT NULL AND "deleted_at" IS NULL)
      OR ("status" = 'deleted' AND "content_type" IS NOT NULL AND "size" IS NOT NULL AND "object_key" IS NOT NULL AND "ready_at" IS NOT NULL AND "terminated_at" IS NULL AND "deleted_at" IS NOT NULL)
    )
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "filepack_files_object_key_idx" ON "filepack_files" USING btree ("object_key")`,
  `CREATE INDEX IF NOT EXISTS "filepack_files_owner_ready_idx" ON "filepack_files" USING btree ("owner_id", "ready_at", "id")`,
  `CREATE INDEX IF NOT EXISTS "filepack_files_ready_idx" ON "filepack_files" USING btree ("ready_at", "id")`,
  `CREATE TABLE IF NOT EXISTS "filepack_upload_attempts" (
    "id" text PRIMARY KEY NOT NULL,
    "file_id" text NOT NULL,
    "owner_id" text NOT NULL,
    "status" text NOT NULL,
    "object_key" text NOT NULL,
    "expected_content_type" text NOT NULL,
    "expected_size" bigint NOT NULL,
    "created_at" timestamp with time zone NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "delete_after" timestamp with time zone NOT NULL,
    "transfer_kind" text DEFAULT 'single' NOT NULL,
    "multipart_session_id" text,
    "part_size" bigint,
    "part_count" bigint,
    CONSTRAINT "filepack_upload_attempts_file_fk" FOREIGN KEY ("file_id") REFERENCES "filepack_files"("id") ON DELETE CASCADE,
    CONSTRAINT "filepack_upload_attempts_status_check" CHECK ("status" IN ('active', 'completed', 'failed', 'aborted', 'expired')),
    CONSTRAINT "filepack_upload_attempts_expected_size_check" CHECK ("expected_size" >= 0),
    CONSTRAINT "filepack_upload_attempts_transfer_check" CHECK (
      ("transfer_kind" = 'single' AND "multipart_session_id" IS NULL AND "part_size" IS NULL AND "part_count" IS NULL)
      OR ("transfer_kind" = 'multipart' AND "part_size" BETWEEN 5242880 AND 5368709120 AND "part_count" BETWEEN 1 AND 10000)
    )
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "filepack_upload_attempts_file_idx" ON "filepack_upload_attempts" USING btree ("file_id")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "filepack_upload_attempts_object_key_idx" ON "filepack_upload_attempts" USING btree ("object_key")`,
  `CREATE INDEX IF NOT EXISTS "filepack_upload_attempts_expiry_idx" ON "filepack_upload_attempts" USING btree ("status", "expires_at", "id")`,
  `CREATE TABLE IF NOT EXISTS "filepack_upload_parts" (
    "attempt_id" text NOT NULL,
    "part_number" bigint NOT NULL,
    "etag" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL,
    CONSTRAINT "filepack_upload_parts_pk" PRIMARY KEY ("attempt_id", "part_number"),
    CONSTRAINT "filepack_upload_parts_attempt_fk" FOREIGN KEY ("attempt_id") REFERENCES "filepack_upload_attempts"("id") ON DELETE CASCADE,
    CONSTRAINT "filepack_upload_parts_number_check" CHECK ("part_number" BETWEEN 1 AND 10000),
    CONSTRAINT "filepack_upload_parts_etag_check" CHECK (char_length("etag") BETWEEN 1 AND 1024)
  )`,
  `CREATE TABLE IF NOT EXISTS "filepack_object_cleanup" (
    "object_key" text PRIMARY KEY NOT NULL,
    "reason" text NOT NULL,
    "claim_id" text UNIQUE,
    "lease_expires_at" timestamp with time zone,
    "delete_after" timestamp with time zone NOT NULL,
    "sealed_at" timestamp with time zone,
    "multipart_session_id" text,
    "created_at" timestamp with time zone NOT NULL,
    CONSTRAINT "filepack_object_cleanup_reason_check" CHECK ("reason" IN ('upload_failed', 'upload_aborted', 'upload_expired', 'file_deleted')),
    CONSTRAINT "filepack_object_cleanup_lease_check" CHECK (("claim_id" IS NULL) = ("lease_expires_at" IS NULL))
  )`,
  `ALTER TABLE "filepack_upload_attempts" ADD COLUMN IF NOT EXISTS "delete_after" timestamp with time zone`,
  `UPDATE "filepack_upload_attempts" SET "delete_after" = "expires_at" + interval '7 days' WHERE "delete_after" IS NULL`,
  `ALTER TABLE "filepack_upload_attempts" ALTER COLUMN "delete_after" SET NOT NULL`,
  `ALTER TABLE "filepack_object_cleanup" ADD COLUMN IF NOT EXISTS "delete_after" timestamp with time zone`,
  `ALTER TABLE "filepack_object_cleanup" ADD COLUMN IF NOT EXISTS "sealed_at" timestamp with time zone`,
  `UPDATE "filepack_object_cleanup" AS cleanup
    SET "delete_after" = COALESCE(attempts."delete_after", cleanup."created_at" + interval '7 days')
    FROM "filepack_upload_attempts" AS attempts
    WHERE cleanup."object_key" = attempts."object_key" AND cleanup."delete_after" IS NULL`,
  `UPDATE "filepack_object_cleanup" SET "delete_after" = "created_at" + interval '7 days' WHERE "delete_after" IS NULL`,
  `ALTER TABLE "filepack_object_cleanup" ALTER COLUMN "delete_after" SET NOT NULL`,
  `DROP INDEX IF EXISTS "filepack_object_cleanup_claim_idx"`,
  `CREATE INDEX IF NOT EXISTS "filepack_object_cleanup_claim_idx" ON "filepack_object_cleanup" USING btree ("sealed_at", "delete_after", "lease_expires_at", "created_at", "object_key")`,
  `ALTER TABLE "filepack_upload_attempts" ADD COLUMN IF NOT EXISTS "transfer_kind" text DEFAULT 'single'`,
  `ALTER TABLE "filepack_upload_attempts" ADD COLUMN IF NOT EXISTS "multipart_session_id" text`,
  `ALTER TABLE "filepack_upload_attempts" ADD COLUMN IF NOT EXISTS "part_size" bigint`,
  `ALTER TABLE "filepack_upload_attempts" ADD COLUMN IF NOT EXISTS "part_count" bigint`,
  `UPDATE "filepack_upload_attempts" SET "transfer_kind" = 'single' WHERE "transfer_kind" IS NULL`,
  `ALTER TABLE "filepack_upload_attempts" ALTER COLUMN "transfer_kind" SET DEFAULT 'single'`,
  `ALTER TABLE "filepack_upload_attempts" ALTER COLUMN "transfer_kind" SET NOT NULL`,
  `DO $$ BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = 'filepack_upload_attempts_transfer_check'
        AND conrelid = 'filepack_upload_attempts'::regclass
    ) THEN
      ALTER TABLE "filepack_upload_attempts" ADD CONSTRAINT "filepack_upload_attempts_transfer_check" CHECK (
        ("transfer_kind" = 'single' AND "multipart_session_id" IS NULL AND "part_size" IS NULL AND "part_count" IS NULL)
        OR ("transfer_kind" = 'multipart' AND "part_size" BETWEEN 5242880 AND 5368709120 AND "part_count" BETWEEN 1 AND 10000)
      );
    END IF;
  END $$`,
  `CREATE TABLE IF NOT EXISTS "filepack_upload_parts" (
    "attempt_id" text NOT NULL,
    "part_number" bigint NOT NULL,
    "etag" text NOT NULL,
    "created_at" timestamp with time zone NOT NULL,
    CONSTRAINT "filepack_upload_parts_pk" PRIMARY KEY ("attempt_id", "part_number"),
    CONSTRAINT "filepack_upload_parts_attempt_fk" FOREIGN KEY ("attempt_id") REFERENCES "filepack_upload_attempts"("id") ON DELETE CASCADE,
    CONSTRAINT "filepack_upload_parts_number_check" CHECK ("part_number" BETWEEN 1 AND 10000),
    CONSTRAINT "filepack_upload_parts_etag_check" CHECK (char_length("etag") BETWEEN 1 AND 1024)
  )`,
  `ALTER TABLE "filepack_object_cleanup" ADD COLUMN IF NOT EXISTS "multipart_session_id" text`,
] as const;

/** Additive D-028 migration for hosts upgrading an existing M2 schema. */
export const d028MigrationStatements = migrationStatements.slice(10, 20);

/** Additive D-031 migration for hosts upgrading a D-028 schema. */
export const d031MigrationStatements = migrationStatements.slice(20);

/** Additive D-028 PostgreSQL migration text. */
export const d028MigrationSql = `${d028MigrationStatements.join(";\n\n")};\n`;

/** Additive D-031 PostgreSQL migration text. */
export const d031MigrationSql = `${d031MigrationStatements.join(";\n\n")};\n`;

/** Reference PostgreSQL migration text; hosts remain responsible for applying it. */
export const migrationSql = `${migrationStatements.join(";\n\n")};\n`;
