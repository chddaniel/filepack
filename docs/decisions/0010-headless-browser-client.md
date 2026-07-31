# ADR 0010 — v0 ships a headless browser client

- Status: accepted; amended by ADR 0031
- Date: 2026-07-28
- Decision register: D-010

## Context

Upload plan/control calls, XHR progress, cancellation, `412` recovery, and
multi-file aggregation are repetitive and security-sensitive browser work.
Leaving them entirely low-level makes the core promise incomplete; React-first
bindings would violate framework neutrality.

## Decision

Filepack ships a separate browser-only headless client. It uses type-only router
inference, `fetch` for control operations, XHR for PUT progress, `AbortSignal`
for cancellation, bounded multi-file concurrency, per-file results, and safe
retry behavior. It has no UI, React, storage credentials, or Node requirement.

## Consequences

- Browser users get consistent direct-upload orchestration.
- `412 Precondition Failed` follows completion verification, never overwrite.
- Server/worker callers use trusted direct API or raw handler protocol instead.
- UI and framework bindings remain separate future packages.

## Alternatives rejected

- Low-level API only: every consumer rebuilds critical upload behavior.
- React-first client: excludes framework-neutral use.
