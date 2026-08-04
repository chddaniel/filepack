# ADR 0006 — v0 delivers opaque private files as attachments

- Status: accepted; amended by ADR 0037
- Date: 2026-07-28
- Decision register: D-006

## Context

Filepack validates declared route policy and storage metadata, not byte
contents. Returning raw inline storage URLs would allow a route-approved but
hostile HTML, SVG, PDF, or executable payload to become an application delivery
surface. A built-in scanner, sniffer, and inline policy would require new byte
processing, provider/runtime behavior, and false-confidence guarantees beyond
the approved v0 boundary.

## Decision

Filepack keeps files private and issues temporary authorized download targets.
Attachment disposition remains default. Inline delivery requires an explicit
request and an exact MIME type in the built-in safe media allowlist, optionally
narrowed by host configuration. Filepack accepts route-approved declared MIME
types but makes no assertion about actual file contents. Filepack does not
provide previews, content sniffing, or malware scanning.

## Consequences

- Filepack UI integrations may request inline media delivery only for configured
  safe media types.
- Hosts needing inline rendering for other types own a separate authenticated
  sanitizer/scanner and delivery boundary.
- Filename handling must encode attachment headers safely and never interpolate
  raw client filename text.
- Threat-model docs must distinguish direct prevention from mitigation and host
  responsibilities.

## Alternatives rejected

- Raw inline targets: unsafe default for uninspected bytes.
- Content sniffing/scanning: valuable future capability, but outside v0.
