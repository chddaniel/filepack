import { PGlite } from "@electric-sql/pglite";
import type { FileRecordStore } from "@filepack/core";
import { fileRecordStoreContract } from "@filepack/core/testing";
import { getTableColumns, getTableName, sql } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it } from "vitest";

import {
  drizzleAdapter,
  filepackFiles,
  filepackObjectCleanup,
  filepackRecordsSchema,
  filepackUploadAttempts,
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

describe("Drizzle schema and migration", () => {
  it("matches the explicit PostgreSQL schema oracle", async () => {
    expect(getTableName(filepackFiles)).toBe("filepack_files");
    expect(getTableName(filepackUploadAttempts)).toBe(
      "filepack_upload_attempts",
    );
    expect(getTableName(filepackObjectCleanup)).toBe("filepack_object_cleanup");
    expect(migrationSql).toBe(`${migrationStatements.join(";\n\n")};\n`);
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
  return [filepackFiles, filepackObjectCleanup, filepackUploadAttempts]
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
        columns: ["lease_expires_at", "created_at", "object_key"],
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
    columns: ["lease_expires_at", "created_at", "object_key"],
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
];
