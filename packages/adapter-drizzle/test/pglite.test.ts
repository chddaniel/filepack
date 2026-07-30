import { PGlite } from "@electric-sql/pglite";
import type { FileRecordStore } from "@filepack/core";
import { fileRecordStoreContract } from "@filepack/core/testing";
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it } from "vitest";

import {
  d028MigrationSql,
  d028MigrationStatements,
  d031MigrationSql,
  d031MigrationStatements,
  drizzleAdapter,
  filepackFiles,
  filepackObjectCleanup,
  filepackRecordsSchema,
  filepackUploadAttempts,
  filepackUploadParts,
  migrationSql,
  migrationStatements,
} from "../src/index.js";

describe("PGlite FileRecordStore contract", () => {
  let activeStore: FileRecordStore | undefined;
  const cases = fileRecordStoreContract({
    createStore() {
      if (activeStore === undefined) {
        throw new Error("Contract database has not been initialized.");
      }
      return activeStore;
    },
  });

  for (const contractCase of cases) {
    it(contractCase.name, async () => {
      const client = new PGlite();
      const db = drizzle(client, { schema: filepackRecordsSchema });
      try {
        for (const statement of migrationStatements) {
          await db.execute(sql.raw(statement));
        }
        activeStore = drizzleAdapter(db);
        await contractCase.run();
      } finally {
        activeStore = undefined;
        await client.close();
      }
    });
  }
});

describe("PGlite cursors", () => {
  it.each([
    "",
    "%",
    "missing-separator",
    encodeURIComponent("not-a-date\nfile-1"),
    encodeURIComponent("1\nfile-1"),
    encodeURIComponent("2026-01-01T00:00:00.000Z\nfile-1\nextra"),
  ])(
    "rejects malformed cursor %# with stable request signaling",
    async (cursor) => {
      const client = new PGlite();
      const db = drizzle(client, { schema: filepackRecordsSchema });
      try {
        for (const statement of migrationStatements) {
          await db.execute(sql.raw(statement));
        }
        const store = drizzleAdapter(db);
        await expect(
          store.listReadyFilesByOwner({ ownerId: "owner-1", cursor, limit: 1 }),
        ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
        await expect(
          store.listReadyFilesForReconciliation({ cursor, limit: 1 }),
        ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      } finally {
        await client.close();
      }
    },
  );
});

describe("Drizzle schema and migration", () => {
  it("matches the explicit PostgreSQL schema oracle", async () => {
    expect(getTableName(filepackFiles)).toBe("filepack_files");
    expect(getTableName(filepackUploadAttempts)).toBe(
      "filepack_upload_attempts",
    );
    expect(getTableName(filepackObjectCleanup)).toBe("filepack_object_cleanup");
    expect(getTableName(filepackUploadParts)).toBe("filepack_upload_parts");
    expect(migrationSql).toBe(`${migrationStatements.join(";\n\n")};\n`);
    expect(d028MigrationSql).toBe(
      `${d028MigrationStatements.join(";\n\n")};\n`,
    );
    expect(d031MigrationSql).toBe(
      `${d031MigrationStatements.join(";\n\n")};\n`,
    );
    expect(migrationStatements.slice(10, 20)).toEqual(d028MigrationStatements);
    expect(migrationStatements.slice(20)).toEqual(d031MigrationStatements);
    expect(readDrizzleSchema()).toEqual(SCHEMA_ORACLE);

    const client = new PGlite();
    const db = drizzle(client, { schema: filepackRecordsSchema });
    try {
      for (const statement of migrationStatements) {
        await db.execute(sql.raw(statement));
      }
      const result = await client.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name LIKE 'filepack_%'
         ORDER BY table_name`,
      );
      expect(result.rows.map((row) => row.table_name)).toEqual([
        "filepack_files",
        "filepack_object_cleanup",
        "filepack_upload_attempts",
        "filepack_upload_parts",
      ]);

      const columns = await client.query<{
        table_name: string;
        column_name: string;
      }>(
        `SELECT table_name, column_name
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name LIKE 'filepack_%'`,
      );
      const migrated = columns.rows
        .map((row) => `${row.table_name}.${row.column_name}`)
        .sort();
      const declared = [
        filepackFiles,
        filepackUploadAttempts,
        filepackUploadParts,
        filepackObjectCleanup,
      ]
        .flatMap((table) =>
          Object.values(getTableColumns(table)).map(
            (column) => `${getTableName(table)}.${column.name}`,
          ),
        )
        .sort();
      expect(migrated).toEqual(declared);

      const constraints = await client.query<CatalogConstraint>(
        `SELECT
           rel.relname AS table_name,
           con.conname AS constraint_name,
           con.contype::text AS constraint_type,
           pg_get_constraintdef(con.oid) AS definition,
           ref.relname AS referenced_table,
           con.confdeltype::text AS delete_action
         FROM pg_constraint con
         JOIN pg_class rel ON rel.oid = con.conrelid
         LEFT JOIN pg_class ref ON ref.oid = con.confrelid
         WHERE rel.relname LIKE 'filepack_%'
           AND con.contype IN ('p', 'u', 'f', 'c')
         ORDER BY rel.relname, con.conname`,
      );
      expect(constraints.rows).toEqual(CATALOG_CONSTRAINT_ORACLE);

      const indexes = await client.query<CatalogIndex>(
        `SELECT
           tbl.relname AS table_name,
           idx.relname AS index_name,
           ind.indisunique AS is_unique,
           array_agg(att.attname ORDER BY key.ordinality) AS columns
         FROM pg_index ind
         JOIN pg_class idx ON idx.oid = ind.indexrelid
         JOIN pg_class tbl ON tbl.oid = ind.indrelid
         JOIN LATERAL unnest(ind.indkey) WITH ORDINALITY
           AS key(attnum, ordinality) ON true
         JOIN pg_attribute att
           ON att.attrelid = tbl.oid AND att.attnum = key.attnum
         WHERE tbl.relname LIKE 'filepack_%'
         GROUP BY tbl.relname, idx.relname, ind.indisunique
         ORDER BY tbl.relname, idx.relname`,
      );
      expect(indexes.rows).toEqual(CATALOG_INDEX_ORACLE);
    } finally {
      await client.close();
    }
  });

  it("applies the additive D-028 migration to an existing M2 schema", async () => {
    const client = new PGlite();
    try {
      await client.exec(`
        CREATE TABLE "filepack_upload_attempts" (
          "id" text PRIMARY KEY NOT NULL,
          "object_key" text NOT NULL,
          "expires_at" timestamp with time zone NOT NULL
        );
        CREATE TABLE "filepack_object_cleanup" (
          "object_key" text PRIMARY KEY NOT NULL,
          "reason" text NOT NULL,
          "claim_id" text,
          "lease_expires_at" timestamp with time zone,
          "created_at" timestamp with time zone NOT NULL
        );
        CREATE INDEX "filepack_object_cleanup_claim_idx"
          ON "filepack_object_cleanup" ("lease_expires_at", "created_at", "object_key");
        INSERT INTO "filepack_upload_attempts" ("id", "object_key", "expires_at")
          VALUES ('attempt-linked', 'objects/linked', '2026-01-01T00:15:00.000Z');
        INSERT INTO "filepack_object_cleanup"
          ("object_key", "reason", "created_at")
          VALUES
            ('objects/linked', 'upload_expired', '2026-01-01T00:16:00.000Z'),
            ('objects/orphan', 'file_deleted', '2026-01-02T00:00:00.000Z');
      `);
      for (const statement of d028MigrationStatements) {
        await client.exec(`${statement};`);
      }

      const attempts = await client.query<{
        id: string;
        delete_after: Date;
      }>(
        `SELECT "id", "delete_after" FROM "filepack_upload_attempts" ORDER BY "id"`,
      );
      expect(attempts.rows).toEqual([
        {
          id: "attempt-linked",
          delete_after: new Date("2026-01-08T00:15:00.000Z"),
        },
      ]);

      const cleanup = await client.query<{
        object_key: string;
        delete_after: Date;
        sealed_at: Date | null;
      }>(
        `SELECT "object_key", "delete_after", "sealed_at"
         FROM "filepack_object_cleanup" ORDER BY "object_key"`,
      );
      expect(cleanup.rows).toEqual([
        {
          object_key: "objects/linked",
          delete_after: new Date("2026-01-08T00:15:00.000Z"),
          sealed_at: null,
        },
        {
          object_key: "objects/orphan",
          delete_after: new Date("2026-01-09T00:00:00.000Z"),
          sealed_at: null,
        },
      ]);

      const nullable = await client.query<{
        table_name: string;
        column_name: string;
        is_nullable: string;
      }>(
        `SELECT table_name, column_name, is_nullable
         FROM information_schema.columns
         WHERE (table_name, column_name) IN (
           ('filepack_upload_attempts', 'delete_after'),
           ('filepack_object_cleanup', 'delete_after'),
           ('filepack_object_cleanup', 'sealed_at')
         )
         ORDER BY table_name, column_name`,
      );
      expect(nullable.rows).toEqual([
        {
          table_name: "filepack_object_cleanup",
          column_name: "delete_after",
          is_nullable: "NO",
        },
        {
          table_name: "filepack_object_cleanup",
          column_name: "sealed_at",
          is_nullable: "YES",
        },
        {
          table_name: "filepack_upload_attempts",
          column_name: "delete_after",
          is_nullable: "NO",
        },
      ]);
    } finally {
      await client.close();
    }
  });

  it("applies the additive D-031 migration to a D-028 schema", async () => {
    const client = new PGlite();
    try {
      await client.exec(`
        CREATE TABLE "filepack_upload_attempts" (
          "id" text PRIMARY KEY NOT NULL,
          "object_key" text NOT NULL
        );
        CREATE TABLE "filepack_object_cleanup" (
          "object_key" text PRIMARY KEY NOT NULL
        );
        INSERT INTO "filepack_upload_attempts" ("id", "object_key")
          VALUES ('attempt-existing', 'objects/existing');
      `);
      for (const statement of d031MigrationStatements) {
        await client.exec(`${statement};`);
      }
      const attempt = await client.query<{
        transfer_kind: string;
        multipart_session_id: string | null;
        part_size: number | null;
        part_count: number | null;
      }>(
        `SELECT "transfer_kind", "multipart_session_id", "part_size", "part_count"
         FROM "filepack_upload_attempts" WHERE "id" = 'attempt-existing'`,
      );
      expect(attempt.rows).toEqual([
        {
          transfer_kind: "single",
          multipart_session_id: null,
          part_size: null,
          part_count: null,
        },
      ]);
      const tables = await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'filepack_upload_parts'`,
      );
      expect(tables.rows).toEqual([{ table_name: "filepack_upload_parts" }]);
      const cleanup = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = 'filepack_object_cleanup'
           AND column_name = 'multipart_session_id'`,
      );
      expect(cleanup.rows).toEqual([{ column_name: "multipart_session_id" }]);
    } finally {
      await client.close();
    }
  });
});

interface CatalogConstraint {
  readonly table_name: string;
  readonly constraint_name: string;
  readonly constraint_type: string;
  readonly definition: string;
  readonly referenced_table: string | null;
  readonly delete_action: string;
}

interface CatalogIndex {
  readonly table_name: string;
  readonly index_name: string;
  readonly is_unique: boolean;
  readonly columns: readonly string[];
}

function readDrizzleSchema() {
  const dialect = new PgDialect();
  return [
    filepackFiles,
    filepackObjectCleanup,
    filepackUploadAttempts,
    filepackUploadParts,
  ]
    .map((table) => {
      const config = getTableConfig(table);
      return {
        table: config.name,
        primaryColumns: config.columns
          .filter((column) => column.primary)
          .map((column) => column.name),
        uniqueColumns: config.columns
          .filter((column) => column.isUnique)
          .map((column) => ({ name: column.uniqueName, column: column.name })),
        foreignKeys: config.foreignKeys
          .map((foreignKey) => {
            const reference = foreignKey.reference();
            return {
              name: foreignKey.getName(),
              columns: reference.columns.map((column) => column.name),
              referencedTable: getTableName(reference.foreignTable),
              referencedColumns: reference.foreignColumns.map(
                (column) => column.name,
              ),
              onDelete: foreignKey.onDelete,
            };
          })
          .sort(compareByName),
        checks: config.checks
          .map((check) => ({
            name: check.name,
            sql: normalizeSql(dialect.sqlToQuery(check.value).sql),
          }))
          .sort(compareByName),
        indexes: config.indexes
          .map((index) => {
            if (index.config.name === undefined) {
              throw new Error("Schema oracle requires named indexes.");
            }
            return {
              name: index.config.name,
              unique: index.config.unique,
              columns: index.config.columns.map((column) => {
                if (!("name" in column) || typeof column.name !== "string") {
                  throw new Error(
                    "Schema oracle requires named index columns.",
                  );
                }
                return column.name;
              }),
            };
          })
          .sort(compareByName),
      };
    })
    .sort((left, right) => left.table.localeCompare(right.table));
}

function compareByName(
  left: { readonly name: string },
  right: { readonly name: string },
): number {
  return left.name.localeCompare(right.name);
}

function normalizeSql(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

const SCHEMA_ORACLE = [
  {
    table: "filepack_files",
    primaryColumns: ["id"],
    uniqueColumns: [],
    foreignKeys: [],
    checks: [
      {
        name: "filepack_files_declared_size_check",
        sql: '"filepack_files"."declared_size" >= 0',
      },
      {
        name: "filepack_files_lifecycle_check",
        sql: '( ("filepack_files"."status" = \'pending\' AND "filepack_files"."content_type" IS NULL AND "filepack_files"."size" IS NULL AND "filepack_files"."object_key" IS NULL AND "filepack_files"."ready_at" IS NULL AND "filepack_files"."terminated_at" IS NULL AND "filepack_files"."deleted_at" IS NULL) OR ("filepack_files"."status" = \'ready\' AND "filepack_files"."content_type" IS NOT NULL AND "filepack_files"."size" IS NOT NULL AND "filepack_files"."object_key" IS NOT NULL AND "filepack_files"."ready_at" IS NOT NULL AND "filepack_files"."terminated_at" IS NULL AND "filepack_files"."deleted_at" IS NULL) OR ("filepack_files"."status" IN (\'failed\', \'aborted\', \'expired\') AND "filepack_files"."content_type" IS NULL AND "filepack_files"."size" IS NULL AND "filepack_files"."object_key" IS NULL AND "filepack_files"."ready_at" IS NULL AND "filepack_files"."terminated_at" IS NOT NULL AND "filepack_files"."deleted_at" IS NULL) OR ("filepack_files"."status" = \'deleted\' AND "filepack_files"."content_type" IS NOT NULL AND "filepack_files"."size" IS NOT NULL AND "filepack_files"."object_key" IS NOT NULL AND "filepack_files"."ready_at" IS NOT NULL AND "filepack_files"."terminated_at" IS NULL AND "filepack_files"."deleted_at" IS NOT NULL) )',
      },
      {
        name: "filepack_files_size_check",
        sql: '"filepack_files"."size" IS NULL OR "filepack_files"."size" >= 0',
      },
      {
        name: "filepack_files_status_check",
        sql: "\"filepack_files\".\"status\" IN ('pending', 'ready', 'failed', 'aborted', 'expired', 'deleted')",
      },
    ],
    indexes: [
      {
        name: "filepack_files_object_key_idx",
        unique: true,
        columns: ["object_key"],
      },
      {
        name: "filepack_files_owner_ready_idx",
        unique: false,
        columns: ["owner_id", "ready_at", "id"],
      },
      {
        name: "filepack_files_ready_idx",
        unique: false,
        columns: ["ready_at", "id"],
      },
    ],
  },
  {
    table: "filepack_object_cleanup",
    primaryColumns: ["object_key"],
    uniqueColumns: [
      {
        name: "filepack_object_cleanup_claim_id_key",
        column: "claim_id",
      },
    ],
    foreignKeys: [],
    checks: [
      {
        name: "filepack_object_cleanup_lease_check",
        sql: '("filepack_object_cleanup"."claim_id" IS NULL) = ("filepack_object_cleanup"."lease_expires_at" IS NULL)',
      },
      {
        name: "filepack_object_cleanup_reason_check",
        sql: "\"filepack_object_cleanup\".\"reason\" IN ('upload_failed', 'upload_aborted', 'upload_expired', 'file_deleted')",
      },
    ],
    indexes: [
      {
        name: "filepack_object_cleanup_claim_idx",
        unique: false,
        columns: [
          "sealed_at",
          "delete_after",
          "lease_expires_at",
          "created_at",
          "object_key",
        ],
      },
    ],
  },
  {
    table: "filepack_upload_attempts",
    primaryColumns: ["id"],
    uniqueColumns: [],
    foreignKeys: [
      {
        name: "filepack_upload_attempts_file_fk",
        columns: ["file_id"],
        referencedTable: "filepack_files",
        referencedColumns: ["id"],
        onDelete: "cascade",
      },
    ],
    checks: [
      {
        name: "filepack_upload_attempts_expected_size_check",
        sql: '"filepack_upload_attempts"."expected_size" >= 0',
      },
      {
        name: "filepack_upload_attempts_status_check",
        sql: "\"filepack_upload_attempts\".\"status\" IN ('active', 'completed', 'failed', 'aborted', 'expired')",
      },
      {
        name: "filepack_upload_attempts_transfer_check",
        sql: '( ("filepack_upload_attempts"."transfer_kind" = \'single\' AND "filepack_upload_attempts"."multipart_session_id" IS NULL AND "filepack_upload_attempts"."part_size" IS NULL AND "filepack_upload_attempts"."part_count" IS NULL) OR ("filepack_upload_attempts"."transfer_kind" = \'multipart\' AND "filepack_upload_attempts"."part_size" BETWEEN 5242880 AND 5368709120 AND "filepack_upload_attempts"."part_count" BETWEEN 1 AND 10000) )',
      },
    ],
    indexes: [
      {
        name: "filepack_upload_attempts_expiry_idx",
        unique: false,
        columns: ["status", "expires_at", "id"],
      },
      {
        name: "filepack_upload_attempts_file_idx",
        unique: true,
        columns: ["file_id"],
      },
      {
        name: "filepack_upload_attempts_object_key_idx",
        unique: true,
        columns: ["object_key"],
      },
    ],
  },
  {
    table: "filepack_upload_parts",
    primaryColumns: [],
    uniqueColumns: [],
    foreignKeys: [
      {
        name: "filepack_upload_parts_attempt_fk",
        columns: ["attempt_id"],
        referencedTable: "filepack_upload_attempts",
        referencedColumns: ["id"],
        onDelete: "cascade",
      },
    ],
    checks: [
      {
        name: "filepack_upload_parts_etag_check",
        sql: 'char_length("filepack_upload_parts"."etag") BETWEEN 1 AND 1024',
      },
      {
        name: "filepack_upload_parts_number_check",
        sql: '"filepack_upload_parts"."part_number" BETWEEN 1 AND 10000',
      },
    ],
    indexes: [],
  },
] as const;

const CATALOG_CONSTRAINT_ORACLE: readonly CatalogConstraint[] = [
  {
    table_name: "filepack_files",
    constraint_name: "filepack_files_declared_size_check",
    constraint_type: "c",
    definition: "CHECK ((declared_size >= 0))",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_files",
    constraint_name: "filepack_files_lifecycle_check",
    constraint_type: "c",
    definition:
      "CHECK ((((status = 'pending'::text) AND (content_type IS NULL) AND (size IS NULL) AND (object_key IS NULL) AND (ready_at IS NULL) AND (terminated_at IS NULL) AND (deleted_at IS NULL)) OR ((status = 'ready'::text) AND (content_type IS NOT NULL) AND (size IS NOT NULL) AND (object_key IS NOT NULL) AND (ready_at IS NOT NULL) AND (terminated_at IS NULL) AND (deleted_at IS NULL)) OR ((status = ANY (ARRAY['failed'::text, 'aborted'::text, 'expired'::text])) AND (content_type IS NULL) AND (size IS NULL) AND (object_key IS NULL) AND (ready_at IS NULL) AND (terminated_at IS NOT NULL) AND (deleted_at IS NULL)) OR ((status = 'deleted'::text) AND (content_type IS NOT NULL) AND (size IS NOT NULL) AND (object_key IS NOT NULL) AND (ready_at IS NOT NULL) AND (terminated_at IS NULL) AND (deleted_at IS NOT NULL))))",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_files",
    constraint_name: "filepack_files_pkey",
    constraint_type: "p",
    definition: "PRIMARY KEY (id)",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_files",
    constraint_name: "filepack_files_size_check",
    constraint_type: "c",
    definition: "CHECK (((size IS NULL) OR (size >= 0)))",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_files",
    constraint_name: "filepack_files_status_check",
    constraint_type: "c",
    definition:
      "CHECK ((status = ANY (ARRAY['pending'::text, 'ready'::text, 'failed'::text, 'aborted'::text, 'expired'::text, 'deleted'::text])))",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_object_cleanup",
    constraint_name: "filepack_object_cleanup_claim_id_key",
    constraint_type: "u",
    definition: "UNIQUE (claim_id)",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_object_cleanup",
    constraint_name: "filepack_object_cleanup_lease_check",
    constraint_type: "c",
    definition: "CHECK (((claim_id IS NULL) = (lease_expires_at IS NULL)))",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_object_cleanup",
    constraint_name: "filepack_object_cleanup_pkey",
    constraint_type: "p",
    definition: "PRIMARY KEY (object_key)",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_object_cleanup",
    constraint_name: "filepack_object_cleanup_reason_check",
    constraint_type: "c",
    definition:
      "CHECK ((reason = ANY (ARRAY['upload_failed'::text, 'upload_aborted'::text, 'upload_expired'::text, 'file_deleted'::text])))",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_upload_attempts",
    constraint_name: "filepack_upload_attempts_expected_size_check",
    constraint_type: "c",
    definition: "CHECK ((expected_size >= 0))",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_upload_attempts",
    constraint_name: "filepack_upload_attempts_file_fk",
    constraint_type: "f",
    definition:
      "FOREIGN KEY (file_id) REFERENCES filepack_files(id) ON DELETE CASCADE",
    referenced_table: "filepack_files",
    delete_action: "c",
  },
  {
    table_name: "filepack_upload_attempts",
    constraint_name: "filepack_upload_attempts_pkey",
    constraint_type: "p",
    definition: "PRIMARY KEY (id)",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_upload_attempts",
    constraint_name: "filepack_upload_attempts_status_check",
    constraint_type: "c",
    definition:
      "CHECK ((status = ANY (ARRAY['active'::text, 'completed'::text, 'failed'::text, 'aborted'::text, 'expired'::text])))",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_upload_attempts",
    constraint_name: "filepack_upload_attempts_transfer_check",
    constraint_type: "c",
    definition:
      "CHECK ((((transfer_kind = 'single'::text) AND (multipart_session_id IS NULL) AND (part_size IS NULL) AND (part_count IS NULL)) OR ((transfer_kind = 'multipart'::text) AND ((part_size >= 5242880) AND (part_size <= '5368709120'::bigint)) AND ((part_count >= 1) AND (part_count <= 10000)))))",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_upload_parts",
    constraint_name: "filepack_upload_parts_attempt_fk",
    constraint_type: "f",
    definition:
      "FOREIGN KEY (attempt_id) REFERENCES filepack_upload_attempts(id) ON DELETE CASCADE",
    referenced_table: "filepack_upload_attempts",
    delete_action: "c",
  },
  {
    table_name: "filepack_upload_parts",
    constraint_name: "filepack_upload_parts_etag_check",
    constraint_type: "c",
    definition:
      "CHECK (((char_length(etag) >= 1) AND (char_length(etag) <= 1024)))",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_upload_parts",
    constraint_name: "filepack_upload_parts_number_check",
    constraint_type: "c",
    definition: "CHECK (((part_number >= 1) AND (part_number <= 10000)))",
    referenced_table: null,
    delete_action: " ",
  },
  {
    table_name: "filepack_upload_parts",
    constraint_name: "filepack_upload_parts_pk",
    constraint_type: "p",
    definition: "PRIMARY KEY (attempt_id, part_number)",
    referenced_table: null,
    delete_action: " ",
  },
];

const CATALOG_INDEX_ORACLE: readonly CatalogIndex[] = [
  {
    table_name: "filepack_files",
    index_name: "filepack_files_object_key_idx",
    is_unique: true,
    columns: ["object_key"],
  },
  {
    table_name: "filepack_files",
    index_name: "filepack_files_owner_ready_idx",
    is_unique: false,
    columns: ["owner_id", "ready_at", "id"],
  },
  {
    table_name: "filepack_files",
    index_name: "filepack_files_pkey",
    is_unique: true,
    columns: ["id"],
  },
  {
    table_name: "filepack_files",
    index_name: "filepack_files_ready_idx",
    is_unique: false,
    columns: ["ready_at", "id"],
  },
  {
    table_name: "filepack_object_cleanup",
    index_name: "filepack_object_cleanup_claim_id_key",
    is_unique: true,
    columns: ["claim_id"],
  },
  {
    table_name: "filepack_object_cleanup",
    index_name: "filepack_object_cleanup_claim_idx",
    is_unique: false,
    columns: [
      "sealed_at",
      "delete_after",
      "lease_expires_at",
      "created_at",
      "object_key",
    ],
  },
  {
    table_name: "filepack_object_cleanup",
    index_name: "filepack_object_cleanup_pkey",
    is_unique: true,
    columns: ["object_key"],
  },
  {
    table_name: "filepack_upload_attempts",
    index_name: "filepack_upload_attempts_expiry_idx",
    is_unique: false,
    columns: ["status", "expires_at", "id"],
  },
  {
    table_name: "filepack_upload_attempts",
    index_name: "filepack_upload_attempts_file_idx",
    is_unique: true,
    columns: ["file_id"],
  },
  {
    table_name: "filepack_upload_attempts",
    index_name: "filepack_upload_attempts_object_key_idx",
    is_unique: true,
    columns: ["object_key"],
  },
  {
    table_name: "filepack_upload_attempts",
    index_name: "filepack_upload_attempts_pkey",
    is_unique: true,
    columns: ["id"],
  },
  {
    table_name: "filepack_upload_parts",
    index_name: "filepack_upload_parts_pk",
    is_unique: true,
    columns: ["attempt_id", "part_number"],
  },
];
