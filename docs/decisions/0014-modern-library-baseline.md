# ADR 0014 — Node 20+, ESM-first, Changesets release baseline

- Status: accepted
- Date: 2026-07-28
- Decision register: D-014

## Decision

Published Filepack packages target Node 20 or newer, ship ESM-first with
explicit export maps and declarations, and do not build CJS by default.
Changesets manages independent package versions and changelogs. pnpm and
Turborepo remain workspace/build tools. `sideEffects: false` is declared only
for truly side-effect-free packages. Peer dependencies are limited to Drizzle
and optional Chatpack types where needed.

## Consequences

- Web-standard runtime support stays first-class.
- CJS is future work triggered by evidence, not a permanent test matrix now.
- CI must verify build, types, lint, format, tests, and package exports.
