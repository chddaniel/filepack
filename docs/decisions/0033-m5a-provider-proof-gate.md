# ADR 0033 — M5A closes with MinIO and real R2 proof

- Status: accepted
- Date: 2026-07-30
- Decision register: D-033
- Amends: D-015, D-016, D-027, D-031, and D-032

## Context

M5A needs provider evidence for create-only multipart completion. The dedicated
MinIO suite passed all S3-compatible single-request and multipart cases. The
credentialed Cloudflare R2 proof passed successful multipart publication and
existing-key preservation.

The available AWS credentials had no accessible S3 bucket. The real AWS proof
ran but failed with `NoSuchBucket` before it could exercise multipart behavior.
This is missing environment access, not provider evidence.

## Decision

Close and commit M5A using the passed MinIO S3-compatible suite and real
Cloudflare R2 conditional-completion proof. Do not represent the failed AWS run
as passed coverage.

Move real AWS conditional-completion proof to the M7 release gate. Filepack
must not claim credentialed AWS multipart verification until that proof passes.
If AWS behavior fails the proof, stop before release and request approval for a
different publication design. Never weaken create-only publication to make a
provider test pass.

## Consequences

- M5B can proceed without mixing its changes into the uncommitted M5A diff.
- MinIO proves the shared S3-compatible implementation over real SigV4 traffic.
- Cloudflare R2 is credentialed and verified for the M5A conditional-completion
  path.
- AWS adapter behavior remains implemented but credentialed verification stays
  pending until M7.
