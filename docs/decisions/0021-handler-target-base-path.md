# ADR 0021 — Handler targets use explicit base-path context

- Status: accepted
- Date: 2026-07-28
- Decision register: D-021
- Amends: D-009 and D-020

## Context

Trusted direct operations return browser-ready upload and download targets.
Handler-proxied targets need a same-origin URL, but the approved Filepack
configuration did not give direct operations the base path needed to construct
one. A handler-only path option would make direct and handler calls disagree.

## Decision

Add optional `basePath` to `FilepackConfig`. It defaults to `/api/filepack` and
is normalized to one leading slash with no trailing slash. Direct operations
use this instance value when serializing handler-proxied targets.

M4's `handler({ auth, basePath? })` keeps an optional local override. The
override applies only to operations invoked through that handler. Without an
override, the handler uses the instance base path.

Direct provider targets remain absolute provider URLs. Handler targets remain
same-origin relative URLs.

## Consequences

- Direct and HTTP entry points can produce valid local target URLs.
- Multiple handlers may mount one Filepack instance at different paths without
  mutating shared configuration.
- Tests must cover defaults, normalization, instance configuration, and
  handler-local overrides.
- Handler-target path templates are defined by ADR 0022.

## Alternatives rejected

- Hard-code `/api/filepack` in direct operations: breaks custom mounts.
- Require callers to rewrite returned URLs: leaks transport behavior.
- Mutate instance configuration from `handler()`: creates cross-request races.
