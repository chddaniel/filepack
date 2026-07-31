# ADR 0036 — Tagged trusted publishing

- Status: accepted
- Date: 2026-07-30
- Decision register: D-036
- Extends: D-014 and D-035

## Context

The version workflow prepares package versions but must not publish on every
merge. Filepack needs one deliberate trigger, exact-commit provider evidence,
no long-lived npm token, and safe recovery when a multi-package publish stops
after only some packages reach the registry.

npm trusted publishing cannot be configured until a package already exists.
The first release therefore has a registry bootstrap constraint that later
releases do not have.

## Decision

Use one protected `release-*` Git tag as the collective release trigger.
Package versions remain independent and come only from Changesets. The tag must
point at the current clean commit on `origin/main`.

A separate GitHub Actions workflow runs repository checks and credentialed AWS
conditional multipart proof before publishing. It uses a protected `npm`
environment, a GitHub-hosted runner, npm OIDC, and no npm token.

The publish script uses pnpm to resolve workspace ranges, canonicalizes the
packed manifest, then creates and publishes the final tarball with npm. It
preflights every registry version before writing. A version with identical
tarball integrity is skipped; different contents fail the whole preflight.
Packages publish in dependency order, so a partial release can resume safely.

The first package versions are created manually with npm-owner 2FA only after
the same checks and separate live-publication approval. Trusted publishers are
attached immediately afterward. Later releases use only the tag workflow.

## Consequences

- Pushing a protected release tag is the explicit CI publication trigger.
- Missing AWS secrets or failed provider proof stops publication.
- Concurrent tag releases serialize and are never cancelled in progress.
- First-release bootstrap remains manual because the registry requires existing
  packages before trusted-publisher configuration.
- A moved tag or changed tarball cannot replace an immutable npm version.

## Alternatives rejected

- Publish on every merge: removes deliberate release approval.
- Long-lived npm token in CI: adds avoidable credential exposure and rotation.
- npm publish directly from workspace directories: can retain invalid
  `workspace:*` dependency ranges.
- One version-derived tag per package: conflicts with one atomic release gate
  for six independently versioned packages.
