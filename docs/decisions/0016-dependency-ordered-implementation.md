# ADR 0016 — Implementation follows seven dependency-ordered milestones

- Status: accepted; remaining milestones amended by ADRs 0030 and 0031
- Date: 2026-07-28
- Decision register: D-016

## Context

Filepack spans core lifecycle rules, persistence, object storage, a Web handler,
a browser client, an optional Chatpack bridge, and release operations. Building
those surfaces together would hide contract gaps behind placeholder adapters.

## Decision

Implement v0 in this order:

1. Core foundation and adapter contracts.
2. Memory and Drizzle record stores.
3. Local and S3-compatible object storage.
4. The Web handler inside core.
5. The headless browser client.
6. The optional Chatpack bridge.
7. Release hardening and Changesets.

Each milestone requires separate approval and evidence before the next begins.

## Consequences

- M1 can prove lifecycle semantics without claiming provider behavior.
- Persistence concurrency is proven before storage and handler integration.
- Public release tooling lands only after every package is usable.

## Alternatives rejected

- Build all packages together: encourages placeholders and obscures ownership.
- Build the browser client first: requires an unstable protocol and handler.
- Build adapters before contracts: lets provider behavior define core semantics.
