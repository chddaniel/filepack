# ADR 0013 — v0 publishes seven focused packages

- Status: accepted; package list amended by ADR 0030
- Date: 2026-07-28
- Decision register: D-013

## Decision

v0 packages are `@filepack/core`, `@filepack/client`,
`@filepack/storage-s3`, `@filepack/storage-local`,
`@filepack/adapter-memory`, `@filepack/adapter-drizzle`, and
`@filepack/chatpack`.

Core owns the Web handler; no `@filepack/server` exists. UI, framework,
transport, scanner, and other provider packages are excluded from v0.

## Consequences

- Browser, server, provider, development, production-record, and optional
  integration dependencies stay isolated.
- Drizzle/Postgres supplies a production-capable records path; memory remains
  explicitly development/test-only.
- Each adapter package can own contract tests without bloating core.
- Provider implementations follow the searchable `adapter-*` package naming
  convention and expose named adapter factories.
