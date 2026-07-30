# ADR 0026 — M2 uses fixed Drizzle PostgreSQL record tables

- Status: accepted; schema amended by ADRs 0028 and 0031
- Date: 2026-07-28
- Decision register: D-026
- Implements: D-008, D-013, D-014, D-015, and D-019

## Context

M2 needs one production-capable `FileRecordStore` without making Filepack own
host database deployment. Driver-neutral transaction claims would weaken the
atomic lifecycle contract, while configurable table mappings would expand the
first adapter's migration and typing surface.

## Decision

Publish `@filepack/adapter-memory` with `memoryAdapter()` for development and
tests. It is the readable reference implementation for third-party record
adapter authors.

Publish `@filepack/adapter-drizzle` with `drizzleAdapter(db)`. It uses
transaction-capable Drizzle
PostgreSQL drivers and these fixed tables:

- `filepack_files`
- `filepack_upload_attempts`
- `filepack_object_cleanup`

The package exports its Drizzle schema and reference PostgreSQL migration text.
Hosts apply migrations; the adapter never auto-migrates. `drizzle-orm` remains
a peer dependency. PGlite runs the self-contained contract suite, while native
PostgreSQL with independent connections proves concurrent worker behavior.

Custom schema/table mapping and non-PostgreSQL databases are excluded from M2.

## Consequences

- Lifecycle transitions and cleanup enqueueing share database transactions.
- Row locks and `SKIP LOCKED` provide exclusive expiry and cleanup work.
- Expired cleanup leases receive a new claim ID, making acknowledgments
  generation-bound.
- Hosts retain database, migration, backup, and deployment ownership.
- Supporting SQLite, MySQL, custom mappings, or transactionless drivers needs a
  later decision and separate evidence.

## Alternatives rejected

- Auto-migration: changes host schema during application startup.
- Configurable tables in M2: complicates typed exports, migrations, and tests
  before adopter evidence.
- Generic SQL or transactionless Drizzle support: cannot preserve approved
  concurrency semantics consistently.
