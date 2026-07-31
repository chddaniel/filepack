# PostgreSQL migrations

The host owns every Filepack schema migration. `@filepack/adapter-drizzle` never
creates or changes tables at runtime.

## New installation

Apply `migrationSql` or each ordered value in `migrationStatements` through the
host migration system before constructing `drizzleAdapter`.

## Existing installation

Apply upgrades once and in order:

1. An original M2 schema applies `d028MigrationSql`.
2. A D-028 schema applies `d031MigrationSql`.
3. A D-031 schema needs no later v0 schema migration.

The statement-array exports are available when the host migration runner does
not accept one SQL string.

## Deployment sequence

1. Back up the database and record the current application revision.
2. Test the exact migration against a production-like copy.
3. Stop old workers that can race schema changes.
4. Apply the migration through one host-controlled migration job.
5. Deploy compatible application code.
6. Start expiry, cleanup, and reconciliation workers.
7. Run record adapter tests against a dedicated PostgreSQL database.

The additive migrations use `IF NOT EXISTS` where PostgreSQL permits it, but
that is not a substitute for host migration history. Rollback must follow the
host's backup and deployment policy; dropping multipart or cleanup columns can
discard active authority and recovery state.
