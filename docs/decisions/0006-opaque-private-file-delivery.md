# ADR 0006 — v0 delivers opaque private files as attachments

- Status: accepted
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

Filepack v0 keeps files private and issues only temporary authorized download
targets with attachment disposition. It accepts route-approved declared MIME
types but makes no assertion about actual file contents. Filepack does not
provide inline delivery, previews, content sniffing, or malware scanning.

## Consequences

- Filepack UI integrations may show attachment metadata and download actions,
  but not rely on a Filepack inline-preview URL.
- Hosts needing inline rendering own a separate authenticated sanitizer/scanner
  and delivery boundary.
- Filename handling must encode attachment headers safely and never interpolate
  raw client filename text.
- Threat-model docs must distinguish direct prevention from mitigation and host
  responsibilities.

## Alternatives rejected

- Raw inline targets: unsafe default for uninspected bytes.
- Built-in sniffing/scanning/inline allowlist: valuable future capability, but
  too broad and operationally undefined for v0.
