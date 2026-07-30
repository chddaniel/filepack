# ADR 0012 — Optional helper bridges Filepack and Chatpack

- Status: superseded by ADR 0030
- Date: 2026-07-28
- Decision register: D-012

## Decision

Ship optional `@filepack/chatpack` helper. It creates versioned namespaced
metadata from ready Filepack records, requires host attachment authorization,
and resolves only after both Chatpack conversation and Filepack file access
checks. Neither core imports the other. Message deletion never cascades to
files; unavailable records resolve explicitly.

## Consequences

- Chatpack users do not install storage adapters unless they use Filepack.
- Stable IDs survive signed URL expiry and independent package releases.
- The bridge is a helper, not a Chatpack plugin; current Chatpack has no plugin
  seam.

ADR 0030 preserves these integration requirements but moves implementation to
Chatpack as `chatpack/file`. Filepack does not publish this helper.
