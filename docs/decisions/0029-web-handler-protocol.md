# ADR 0029 — M4 uses one strict Web handler protocol

- Status: accepted; multipart routes amended by ADR 0031
- Date: 2026-07-29
- Decision register: D-029
- Amends: D-005, D-009, D-011, D-018, D-020, D-021, and D-022

## Context

Core already owned trusted lifecycle operations and serialized local transfer
targets. Frameworks still needed one exact HTTP boundary for authentication,
input validation, lifecycle calls, capability redemption, and safe errors.

## Decision

`FilepackApi.handler({ auth, basePath? })` returns one Web-standard dispatcher
as `fetch`, `GET`, `POST`, `PUT`, and `DELETE`. Verb properties reference the
same function. A handler-local base path does not mutate its Filepack instance.

Control routes authenticate exactly once. Local upload and download transfer
routes use their temporary capability and never call session auth. Routes and
methods match exactly. POST control routes require JSON. Upload-plan JSON is
strict UTF-8, allows only `route`, `routeInput`, and `files`, and is limited to
2 MiB. File-list queries allow only one `cursor` and one `limit`.
Malformed cursors are invalid requests. Complete, abort, and prepare-download
requests accept no body. Handler download targets use
`/downloads/v1.{encodeURIComponent(capability)}` so opaque capability values
round-trip as one versioned wire segment.

The endpoint table and status mapping are normative in
[`UPLOAD_PROTOCOL.md`](../UPLOAD_PROTOCOL.md) and
[`ERRORS.md`](../ERRORS.md). JSON uses `no-store` and contains only stable safe
errors. Handler downloads disable sniffing and use private no-store caching.
Attachment is default; explicit inline delivery is limited to the configured
safe media allowlist. Maintenance methods are never routed over HTTP.

## Consequences

- Framework packages can export or wrap one portable handler.
- Host authentication is separate from bearer-capability transfer authority.
- Handler-local paths can coexist without shared-instance mutation.
- Browser, framework, CORS, CSRF, rate-limit, and quota behavior stay outside
  core.

## Alternatives rejected

- Framework-specific handlers: duplicates security and serialization logic.
- Session auth on capability routes: changes approved transfer authority.
- Loose JSON or query forwarding: permits ambiguous browser input.
- HTTP maintenance endpoints: broadens trusted operational authority.
