# Filepack record stores

Filepack provides two implementations of the `FileRecordStore` contract.

## Memory

Install and create one isolated store:

```ts
import { memoryAdapter } from "@filepack/adapter-memory";

const records = memoryAdapter();
```

Use it for tests and local development. Restarting the process loses all
records and cleanup work.

## Drizzle and PostgreSQL

Create a Drizzle PostgreSQL database with the exported schema, then pass it to
the adapter:

```ts
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  drizzleAdapter,
  filepackRecordsSchema,
} from "@filepack/adapter-drizzle";

const client = postgres(process.env.DATABASE_URL!);
const db = drizzle(client, { schema: filepackRecordsSchema });
const records = drizzleAdapter(db);
```

The adapter supports transaction-capable Drizzle PostgreSQL drivers only.
Configure the database with `filepackRecordsSchema` so its type includes the
four exported tables.

## Migrations

Filepack never creates tables during adapter startup. Apply `migrationSql` or
the ordered `migrationStatements` through the host application's migration
system before using the store.

Hosts upgrading an existing M2 schema can apply `d028MigrationSql` or
`d028MigrationStatements`. This additive migration stores attempt cleanup
deadlines plus cleanup marker state.

Hosts upgrading a D-028 schema can apply `d031MigrationSql` or
`d031MigrationStatements`. This additive migration stores the transfer kind,
multipart session and geometry, durable part receipts, and cleanup session ID.

The fixed tables are:

- `filepack_files`
- `filepack_upload_attempts`
- `filepack_upload_parts`
- `filepack_object_cleanup`

Custom schemas and table mapping are not supported in M2. The host owns backup,
rollback, retention, and migration deployment.

## Cleanup workers

Termination, expiry, and deletion enqueue durable cleanup in the same database
transaction as the state change. Workers receive exclusive expiring leases.
Workers first seal a zero-byte terminal marker, defer cleanup until
`deleteAfter`, then delete it. Only the current live claim can defer or
acknowledge cleanup; abandoned leases can be reclaimed with a new claim ID.

Use `FILEPACK_POSTGRES_URL` when running the Drizzle package tests against a
dedicated PostgreSQL database. PGlite covers the full shared contract locally;
native PostgreSQL adds independent-connection race evidence.

## Create another adapter

Implement `FileRecordStore` from `@filepack/core` and return it from a named
factory such as `yourAdapter(options)`. Start from
`packages/adapter-memory/src/index.ts`, then run every shared case exported by
`fileRecordStoreContract` from `@filepack/core/testing`. The shared suite proves
the lifecycle, owner isolation, idempotency, cleanup lease, race, and cursor
requirements. It also proves multipart session compare-and-set and atomic,
same-ETag-idempotent part receipts. Add database-native tests for
provider-specific concurrency.
