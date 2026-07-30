# ADR 0020 — M1 uses one exact public TypeScript contract

- Status: accepted; amended by ADRs 0021, 0022, 0023, 0024, 0025, 0028, 0029,
  and 0031
- Date: 2026-07-28
- Decision register: D-020

## Context

The architecture fixed behavior and package boundaries but intentionally left
public operation, record, adapter-data, and error shapes unresolved. M1 cannot
implement contract suites safely while those names and results remain implicit.

## Decision

Approve the exact M1 TypeScript declarations in `API_REFERENCE.md` and
`ERRORS.md`.

The contract uses JSON-safe ISO timestamp strings, opaque string identities,
separate server records and safe outward `FilepackFile` data, type-only
Standard Schema inference, `createFilepack` with trusted direct operations, the
approved ObjectStorage and FileRecordStore methods, and stable Filepack error
codes.

Server record types may contain `ownerId` and `objectKey`. Handler and browser
responses use `FilepackFile`, which contains neither. Standard Schema output is
persisted only after strict JSON-value validation.

M4 still owns exact HTTP serialization and handler error mapping. M5 still owns
the browser-client factory and orchestration API.

## Consequences

- M1 may implement and test public contracts without inventing names in code.
- Adapter packages can compile against one shared contract suite.
- Later milestones may add handler and client surfaces without changing direct
  lifecycle semantics.
- Any incompatible change to these declarations requires a superseding ADR and
  migration note.
