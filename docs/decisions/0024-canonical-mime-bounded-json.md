# ADR 0024 — Canonical MIME values and bounded exact JSON metadata

- Status: accepted
- Date: 2026-07-28
- Decision register: D-024
- Amends: D-002, D-020

## Context

M1 accepted MIME patterns case-insensitively but persisted the descriptor's
original casing. A provider returning the equivalent canonical lowercase value
could then make completion fail terminally.

The first recursive JSON copy also allowed special keys to invoke object
setters, silently retained sparse arrays, discarded decorated array fields, and
could exhaust the call stack on deeply nested schema output.

## Decision

After descriptor validation, core copies descriptors and canonicalizes the
concrete MIME type to ASCII lowercase. Authorization, upload preparation,
pending records, completion comparison, and ready records use that canonical
value. Route patterns remain case-insensitive.

Route metadata uses an iterative exact-copy traversal. It safely preserves all
enumerable string keys, including `__proto__` and `constructor`, accepts plain
and null-prototype objects, permits shared acyclic references, and rejects
cycles, accessors, non-enumerable object properties, symbols, sparse arrays,
and decorated arrays.

Metadata has fixed server-side budgets:

- Maximum nesting depth: 64.
- Maximum aggregate value nodes: 10,000.
- Maximum UTF-8 encoded JSON size: 1 MiB.

Exceeding any budget returns `INVALID_ROUTE_METADATA`.

## Consequences

- Case-equivalent MIME values cannot create a terminal mismatch.
- Authorization sees the same canonical descriptor persisted and signed later.
- Metadata cannot mutate copied-object prototypes or overflow recursive calls.
- Very large but otherwise valid schema output is rejected deterministically.

## Alternatives rejected

- Compare MIME types case-insensitively only at completion: leaves signing,
  authorization, and persistence with inconsistent representations.
- `JSON.stringify`/`JSON.parse` cloning: silently coerces sparse arrays and
  cannot express the required stable error boundary by itself.
- Unbounded iterative traversal: avoids stack overflow but not resource abuse.
