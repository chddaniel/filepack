# ADR 0015 — Layered contract-first testing

- Status: accepted; amended by ADRs 0030 and 0031
- Date: 2026-07-28
- Decision register: D-015

## Decision

Filepack uses unit/state/security tests, Web handler tests, shared storage and
record contract suites, local/memory integration, browser-client tests,
type-level tests, package/export checks, and example/docs smoke tests. Real
S3-compatible integration is isolated from default self-contained CI and
supplements—not replaces—fast contract tests. Chatpack tests belong to the
external `chatpack/file` integration.

## Consequences

- Adapter authors prove exact contract behavior.
- Browser and provider claims have dedicated evidence.
- Public examples and export maps cannot silently drift.
