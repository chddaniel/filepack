# ADR 0001 — v0 ships a minimal secure file lifecycle

- Status: accepted; amended by ADRs 0030 and 0031
- Date: 2026-07-28
- Decision register: D-001

## Context

Filepack must solve more than byte transfer: applications need stable file
identity, private access, deletion, and a small Chatpack attachment path.
Shipping only upload would make every adopter rebuild those boundaries.
Shipping an asset-management platform would expand v0 across public delivery,
sharing, media processing, and provider-specific behavior.

## Decision

v0 includes single-request upload attempts; verified, stable, private file
records; metadata retrieval; owner-scoped paginated listing; authorized
temporary download targets; idempotent deletion; route-validated metadata;
cleanup/reconciliation design; and an optional Chatpack bridge.

v0 excludes public files, replacement, ownership transfer, folders, search,
durable user-managed temporary files, multipart/resumability, remote imports,
transformations, virus-scanning integration, and UI. A replacement is modeled
as a new file record plus an application-owned reference update.

Upload attempts may expire but are not attachable files. Files are private by
default; signed download targets are temporary capabilities, never identity.

## Consequences

- File record and storage contracts need retrieve, list, download-target,
  delete, and cleanup capabilities in addition to upload completion.
- All access operations need one host-provided authorization model.
- Chatpack can depend on ready stable IDs without Filepack depending on
  Chatpack.
- Future asset-management features need explicit decisions and migrations;
  they are not implied by this ADR.

## Alternatives rejected

- Upload-only v0: small implementation, but pushes secure management back to
  every adopter.
- Asset-management v0: broad product surface and operational risk before core
  lifecycle contracts are proven.
