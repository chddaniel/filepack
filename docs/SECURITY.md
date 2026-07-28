# Filepack security

> Status: M1 core validation, lifecycle, cleanup orchestration, and contracts
> are implemented through D-025. Handler and concrete adapters remain pending.

## Trust boundary

Browser input, file descriptors, file names, declared content types, byte
sizes, upload target URLs, and completion requests are untrusted. M1 direct
operations accept a trusted host actor, validate route input, authorize
operations, create object keys, and verify storage objects before readiness.
M4 will add the handler authentication and serialization boundary.

Storage credentials never enter the browser. Upload and download targets are
temporary bearer capabilities, not file identity.

Handler download capabilities are single-purpose and object-bound. Only
`openDownload` may redeem them; the capability, not client input, selects the
object. Expired or unknown capabilities reveal no object metadata.

Local upload capability travels only in `x-filepack-upload-capability`, not in
the URL. Before accepting bytes, the handler requires the attempt to remain
active and the declared content type to match. Storage independently validates
capability binding and expiry.

## Authentication

```ts
interface FilepackActor {
  id: string;
  [key: string]: unknown;
}

type AuthHook = (
  request: Request,
) => FilepackActor | null | Promise<FilepackActor | null>;
```

`id` must be non-empty. `null` is unauthenticated. Filepack owns neither user
records nor sessions; extra actor fields are available only to host hooks.

## Authorization

| Operation                         | Rule                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------- |
| Create upload plan                | Authenticated actor; then route `authorizeUpload` after input validation                          |
| Complete / abort attempt          | Authenticated actor whose id owns the attempt                                                     |
| List files                        | Authenticated actor; records filtered by derived `ownerId`                                        |
| Read metadata / download / delete | Owner by default; `authorizeFile` may explicitly allow                                            |
| Chatpack attachment access        | Deferred bridge must require both host conversation authorization and Filepack file authorization |

`ownerId` is derived only from `actor.id` during plan creation. It is never
accepted from browser input or route metadata. A rejected upload creates no
record, attempt, object key, or target.

Completion retrieves attempt data only through an owner-scoped semantic store
operation. The lookup returns active, completed, or terminal lifecycle state;
it does not expose another owner's attempt or generic attempt CRUD.

## Hook contracts

`authorizeUpload({ actor, input, files })` belongs to a route. It may be async
and returns an allow/deny result. Its default allows an authenticated actor.

`authorizeFile({ actor, file, action })` belongs to the Filepack instance.
`action` is `"readMetadata"`, `"download"`, or `"delete"`; its default allows
only `file.ownerId === actor.id`. The hook broadens access only through trusted
host code. It does not broaden owner-scoped listing in v0.

## File-content and download policy

Filepack validates route policy and provider metadata; it does not inspect file
bytes or establish that a declared MIME type is true. All v0 Filepack download
targets are private and force attachment disposition. Filepack issues no public
or inline target, so it cannot turn uninspected HTML, SVG, PDFs, or executables
into active browser content.

Content sniffing, malware scanning, inline delivery, and a general policy
engine are deferred future work. Hosts that need inline rendering in v0 own the
authenticated delivery, sanitization, CSP, and scanning boundary themselves.

## v0 threat model

| Risk                                   | v0 posture                                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Disallowed declared type               | Prevent: route policy preflight plus signed content-type and completion metadata check                                    |
| Spoofed MIME / hostile bytes           | Mitigate: no content-truth claim; private attachment-only delivery                                                        |
| Oversized direct PUT                   | Mitigate: preflight, provider metadata verification, deletion; host owns rate limits and quota                            |
| Modified route metadata                | Prevent: server-side Standard Schema validation before authorization and persisted parsed JSON only                       |
| Hostile or excessive route metadata    | Prevent: prototype-safe exact copy with depth, node-count, and UTF-8 encoded-size budgets                                 |
| Guessed file or attempt id             | Prevent: implementation must use cryptographically random opaque IDs; authorization still required                        |
| Another user's file access             | Prevent: authenticated owner default and explicit file-access hook                                                        |
| Expired/replayed upload target         | Prevent: short expiry and create-only PUT; capability remains secret-bearing until expiry                                 |
| Arbitrary object key / overwrite       | Prevent: server-generated unique attempt key and signed `If-None-Match: *`                                                |
| Foreign completion / abort             | Prevent: attempt-owner authorization and terminal state checks                                                            |
| Malicious file name / header injection | Prevent: never interpolate raw names into headers; use safe attachment filename encoding and generated fallback           |
| Public bucket exposure                 | Host responsibility: Filepack issues no public target but cannot prove bucket policy is private                           |
| Storage credential leak                | Prevent: credentials remain server-side; targets are temporary capabilities only                                          |
| Signed target leak                     | Mitigate: short expiry, owner authorization before issue, no logging guidance; bearer leaks cannot be revoked generically |
| Arbitrary local object read            | Prevent: handler download capability selects one object; `openDownload` accepts no client object key                      |
| Abandoned-upload denial of service     | Mitigate: attempt expiry, orphan cleanup, and host rate limiting/quota                                                    |
| Cleanup worker crash                   | Mitigate: durable cleanup work with expiring exclusive leases and idempotent storage deletion                             |
| Record/object inconsistency            | Mitigate: atomic completion, durable cleanup, maintenance-only reconciliation, and bounded terminal retention             |
