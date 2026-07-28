# ADR 0023 — Router constraints use a phantom marker and direct downloads are URL-only

- Status: accepted
- Date: 2026-07-28
- Decision register: D-023
- Amends: D-020

## Context

The original `FilepackRouter` widened every `authorizeUpload` input to
`unknown`. Under strict function-parameter variance, a valid route callback
accepting its schema's parsed output could not satisfy that constraint. A
strict TypeScript probe failed with `TS2322`.

The approved direct `PreparedDownload` also allowed required request headers,
while `prepareFileDownload` intentionally returned only URL and expiry. Such
headers would be silently lost.

## Decision

`route()` returns `UploadRoute<TSchema>` with a private phantom schema marker.
`FilepackRouter` constrains only that marker through `AnyUploadRoute`, not the
authorization callback. `RouteInput` continues to infer the concrete schema
input. The marker adds no runtime registry or builder state.

Remove `headers` from direct `PreparedDownload`. Direct adapters encode
attachment disposition into the signed URL. Handler-mode downloads remain
capability URLs.

## Consequences

- Route-specific authorization callbacks retain their exact parsed input under
  strict TypeScript.
- `typeof routes` satisfies `FilepackRouter` without callback bivariance or
  `any`.
- Direct download results cannot discard required request headers because none
  are allowed by contract.
- Type tests must compile a concrete transformed schema route through
  `createFilepack`.

## Alternatives rejected

- Widen route callback input to `unknown`: loses approved typed authorization.
- Use a bivariant callback hack: weakens strict type safety.
- Add headers to outward download results: complicates attachment navigation
  when S3/R2 can encode required response behavior in the signed URL.
