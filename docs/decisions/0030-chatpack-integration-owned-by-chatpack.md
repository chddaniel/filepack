# ADR 0030 — Chatpack owns the Filepack integration

- Status: accepted
- Date: 2026-07-29
- Decision register: D-030
- Supersedes: D-012
- Amends: D-001, D-003, D-005, D-006, D-013, and D-016

## Context

The planned `@filepack/chatpack` package would make Filepack own an integration
whose public surface and release cycle belong to Chatpack. Chatpack can depend
on Filepack without either core package importing the other.

The integration requirements remain useful. Removing the Filepack package must
not remove the security, metadata, authorization, or lifecycle design.

## Decision

Do not publish `@filepack/chatpack`. Remove its milestone and success criterion
from Filepack v0. Chatpack will implement the integration as `chatpack/file`.

Keep `docs/CHATPACK.md` as the Filepack-to-Chatpack handoff. The integration
must keep these requirements:

- create attachment metadata only from ready files;
- use versioned, namespaced metadata;
- store stable file IDs, never signed URLs, object keys, or credentials;
- require both Chatpack conversation access and Filepack file access;
- resolve deleted or unavailable files to an explicit unavailable state; and
- never cascade message deletion to file deletion.

Filepack core stays unaware of Chatpack. Filepack continues to own file
authorization, lifecycle, and protected download preparation.

## Consequences

- Filepack v0 publishes six runtime packages instead of seven.
- Chatpack owns the integration API, tests, documentation, and release timing.
- Filepack retains the complete integration design as a handoff, not as an npm
  package commitment.
- The former M6 identifier remains reserved in historical documents. It is not
  reassigned to another Filepack milestone.
