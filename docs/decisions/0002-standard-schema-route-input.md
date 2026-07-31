# ADR 0002 — Routes use Standard Schema input and type-only inference

- Status: accepted
- Date: 2026-07-28
- Decision register: D-002

## Context

Route metadata must be runtime-validated before authorization but Filepack must
not force every application onto one validation library. The same route names
and input types must reach the browser client without importing server runtime
configuration.

## Decision

Routes are declared in a plain object. `route()` is an inference helper, not a
builder API. A route may declare an `input` compatible with Standard Schema v1;
Filepack has no default validator and does not bundle Zod, Valibot, or another
vendor library.

The server validates `input` before authorization and upload planning. Parsed
output becomes persisted route metadata only when JSON-compatible. There is no
generic unvalidated client metadata input.

Applications export a type alias for their router. The client uses this type
only, preserving route-name and input inference while avoiding runtime imports
of server configuration.

## Consequences

- Filepack needs a small Standard Schema v1 consumer and JSON-value guard.
- Route authorization receives typed parsed input, never raw request JSON.
- Browser bundles stay independent of server runtime and storage adapters.
- Validator transformations producing non-JSON values are rejected.
- Factory, client, protocol, and error details remain separate decisions.

## Alternatives rejected

- First-party schema DSL: locks Filepack into validation features and adds
  maintenance surface.
- Generic validation callback: weakens type inference and error consistency.
