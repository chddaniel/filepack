# ADR 0035 — Release foundation precedes external certification

- Status: accepted
- Date: 2026-07-30
- Decision register: D-035
- Amends: D-014, D-015, D-016, and D-033

## Context

Filepack can prepare reproducible packages and release automation without npm
publisher access or an accessible AWS test bucket. Treating those external
requirements as repository work would either block useful hardening or invite
an unverified release claim.

## Decision

Split M7 into two gates.

M7A owns the repository release foundation: six independently versioned public
packages, Changesets version pull requests, package dry-run checks, real-browser
MinIO CORS evidence, maintenance integration evidence, maintained docs, and
private Filepack-specific example apps. The workflow may create or update a
version pull request. It cannot publish packages.

M7B owns external certification: credentialed AWS conditional multipart proof
against an existing isolated bucket, npm `@filepack` scope ownership, trusted
publishing setup, final certification, and any authorized live publish.

## Consequences

- M7A needs no npm token, cloud resource creation, or live publication.
- Package manifests remain `0.0.0`; the initial changeset prepares `0.1.0` in a
  later version pull request.
- AWS S3 remains implemented but not credentialed-certified.
- No release is complete until M7B passes and maintainers authorize it.

## Alternatives rejected

- Auto-publish on merge: external publisher state is not certified.
- Create an AWS bucket for proof: resource creation was not authorized.
- Call MinIO proof AWS proof: S3 compatibility is not credentialed AWS evidence.
