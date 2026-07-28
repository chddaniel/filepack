# ADR 0018 — Handler downloads use capability-scoped redemption

- Status: accepted; handler target path amended by ADR 0022
- Date: 2026-07-28
- Decision register: D-018
- Amends: D-007

## Context

Private local downloads need the core Web handler to return stored bytes. The
five-operation ObjectStorage contract could create a handler target but had no
purpose-level operation to redeem that target into a Web stream. Arbitrary
key-based reads would expose a broader and less safe storage API.

## Decision

Add `openDownload` to `ObjectStorage`. `prepareDownload` returns either a direct
private attachment target or a temporary handler target containing an opaque
capability. `openDownload` accepts that capability, not an object key, and
returns the bound object's bytes as `ReadableStream<Uint8Array>` plus required
response facts.

The adapter owns capability generation, object binding, and expiry. Unknown or
expired capabilities return the same unavailable result. Core owns safe
attachment response headers. An adapter that returns a handler target must
support its redemption across the runtime topology it documents.

## Consequences

- Local storage can serve protected downloads through the core handler.
- Browser input cannot select arbitrary local object keys.
- Direct S3/R2 downloads keep using short-lived signed attachment targets.
- Shared storage tests must cover capability binding, expiry, and unavailable
  behavior for handler-mode downloads.

## Alternatives rejected

- Public or `file:` URLs: violate private delivery.
- Generic `readObject(key)`: exposes broader object access than download needs.
- Holding a stream between control and download requests: does not work across
  serverless requests or process restarts.
