# ADR 0009 — Web handler and direct API live in core

- Status: accepted; base-path context amended by ADR 0021
- Date: 2026-07-28
- Decision register: D-009

## Context

Filepack needs one framework-neutral HTTP surface plus trusted server calls.
A separate server package adds installation and versioning overhead but has no
distinct runtime or dependency boundary: the handler uses only Web `Request`
and `Response`.

## Decision

`@filepack/core` owns domain API and `handler()`. The handler is Web-standard,
defaults to `/api/filepack`, accepts `basePath`, and exposes generic `fetch`
plus verb aliases. Trusted direct API calls take an explicit actor; handler
calls resolve it through configured auth.

Future framework integrations are thin wrappers around this handler. No
`@filepack/server` package exists in v0.

## Consequences

- One behavior and test harness across Next.js, Bun, Deno, Workers, and Node
  bridges.
- Core package must retain Web-runtime compatibility.
- Framework packages cannot introduce alternative protocol semantics.

## Alternatives rejected

- Separate server package: no proven boundary yet.
- Framework-specific handlers: violates framework-neutral contract.
