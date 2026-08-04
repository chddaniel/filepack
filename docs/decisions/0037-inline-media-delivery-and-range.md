# ADR 0037 — Explicit safe inline media delivery and byte ranges

- Status: accepted
- Date: 2026-08-04
- Decision register: D-037
- Amends: D-006, D-018, D-023, and D-029

## Context

Future Chatpack file integration needs authorized image, audio, and video
delivery. Filepack must not turn route-approved HTML, SVG, PDF, Office files, or
executables into browser content. Media playback also needs HTTP byte ranges for
local handler targets.

## Decision

`prepareFileDownload` accepts optional `delivery: "attachment" | "inline"`.
Attachment remains default. Inline delivery succeeds only when the verified
record MIME type is in Filepack's exact safe media allowlist. Hosts may provide
`inlineContentTypes` to narrow that list; configuration cannot add SVG, HTML,
PDF, Office, executable, or other non-media types.

Delivery mode is carried by direct and handler targets. S3-compatible adapters
encode the selected disposition into the signed GET. Handler capabilities bind
the mode and return it with redeemed bytes. Handler responses set safe media
headers, including `Content-Disposition`, `Content-Type`, `Content-Length`,
`Accept-Ranges`, and `Content-Range` for `206` responses.

Handler redemption accepts one HTTP byte range. Local storage slices the opened
file without exposing an object key. Unsatisfiable or malformed ranges return
stable `RANGE_NOT_SATISFIABLE` with HTTP `416`. Direct S3/R2 targets remain
provider-native signed GETs; provider range behavior is unchanged.

## Consequences

- Existing callers keep attachment delivery without changes.
- Inline delivery does not claim that declared bytes are safe or scanned.
- SVG, HTML, PDF, Office, and executable types remain attachment-only.
- No thumbnails, transcoding, scanning, variants, or general policy engine are
  added.
