# ADR 0004 — Production uses create-only signed PUT; local uses handler PUT

- Status: accepted; amended by ADRs 0022 and 0031
- Date: 2026-07-28
- Decision register: D-004

## Context

Filepack needs direct production uploads for cost and runtime portability, but
also needs progress, retry, target-replay safety, S3/R2 parity, and usable local
development. AWS POST policies can enforce upload size at the provider, but
Cloudflare R2 does not support presigned HTML-form POST uploads.

## Decision

Production adapters issue short-lived S3-compatible presigned PUT targets for
unique attempt object keys. Targets bind `Content-Type` and
`If-None-Match: *`, so first successful write wins and later replay cannot
overwrite it. The browser transfers bytes with XHR, then completes through the
trusted handler.

The local adapter returns a temporary same-origin Filepack handler PUT target.
It shares the public target shape of production targets but intentionally
proxies bytes because local disk has no presigned-object protocol.

The trusted handler exposes create-plan, complete, and abort operations. It
validates route input and client descriptors before planning, but verifies
provider-observed metadata before readiness. v0 does not inspect file content,
require checksums, or promise provider-side maximum-size enforcement for direct
PUT.

## Consequences

- S3/R2 CORS must permit PUT and exact signed headers from expected origins.
- Oversized direct PUTs are detected after upload and deleted; host rate limits
  and quotas remain important abuse controls.
- A `412` after uncertain PUT is not retried with another write; client calls
  completion to discover whether the object already exists.
- Storage adapters need create-only target, object verification, and cleanup
  support.
- Multipart, resumable transfer, POST policies, and provider-specific targets
  remain out of v0.

ADR 0031 brings provider-native multipart transfer into v0. Single-request PUT
remains the small-file path. Multipart final publication must preserve the
create-only invariant.

## Alternatives rejected

- Proxy all production bytes through Filepack: contradicts direct-to-storage
  goal and weakens serverless/edge fit.
- Presigned POST policy: stronger AWS length enforcement but no R2 parity.
