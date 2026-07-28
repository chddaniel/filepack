# ADR 0025 — Adapter contracts ship from a runner-neutral testing subpath

- Status: accepted
- Date: 2026-07-28
- Decision register: D-025
- Implements: D-015, D-020

## Context

The first M1 contract helpers imported Vitest, were excluded from build output,
and assumed every ObjectStorage adapter used handler capabilities. M2 and M3
packages could not consume them, and a direct S3-compatible adapter could not
run them.

## Decision

`@filepack/core/testing` is an explicit ESM export containing runner-neutral
`AdapterContractCase` arrays. A test runner registers each case using its own
`describe`/`it` functions. Core gains no runtime dependency on Vitest.

The ObjectStorage suite has handler and direct delivery variants. Direct
fixtures provide transfer callbacks so the suite can exercise real signed PUT
and GET targets. The FileRecordStore suite covers ownership, identity
collisions, idempotency, object binding, completion/abort/expiry races,
concurrent deletion, cleanup claim exclusivity, stale acknowledgments, owner
pagination, and maintenance traversal.

## Consequences

- Every adapter package can import one supported contract suite.
- Direct and handler behavior share common assertions without pretending their
  transfer mechanisms are identical.
- Real database and provider integrations remain required in M2 and M3; the
  runner-neutral suite does not claim those environments exist in default CI.

## Alternatives rejected

- Publish Vitest-bound helpers: forces a test-runner runtime dependency.
- Keep relative imports into core test files: breaks package isolation and
  installed-package verification.
- Add an eighth test-contract package: violates the approved package boundary
  without an independent runtime responsibility.
