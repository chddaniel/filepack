# ADR 0005 — Host actors, route upload checks, and global file access

- Status: accepted
- Date: 2026-07-28
- Decision register: D-005

## Context

Filepack must use application authentication without owning users. Owner-only
access is a safe baseline, but applications need a narrow way to authorize
shared downloads, including future Chatpack attachment rendering. A full
policy/principal system is too large for v0.

## Decision

The host provides `auth(request) -> FilepackActor | null`. `FilepackActor`
requires a non-empty `id`; additional fields remain available to host hooks.
The handler resolves it once per request.

Every record and attempt derives `ownerId` from `actor.id` on upload-plan
creation. Client input cannot choose ownership. A route's optional
`authorizeUpload({ actor, input, files })` runs after input validation and
before Filepack creates anything; its default allows the authenticated actor.

The instance-level optional
`authorizeFile({ actor, file, action: "readMetadata" | "download" | "delete" })`
defaults to owner-only access. Completion and abort require the attempt owner.
Listing remains owner-scoped with no broadening hook in v0.

## Consequences

- Core needs no users table, session format, or framework dependency.
- Shared access is explicit trusted host code, not client metadata.
- Route input can safely drive resource checks because it is parsed before the
  upload authorization hook.
- Chatpack bridge must combine conversation authorization with this file-access
  check; Filepack core never imports Chatpack membership logic.
- Team-wide or arbitrary-principal listing is deferred rather than silently
  leaking records through a generic policy hook.

## Alternatives rejected

- Hard-coded owner-only access: blocks legitimate sharing without a stable
  extension seam.
- General policy engine: adds principals, delegation, and policy failure modes
  before v0 needs them.

## Future evolution

A general policy engine is explicitly deferred for future development. It will
need its own decision, migration plan, and listing semantics before it may
broaden v0 owner-scoped access.
