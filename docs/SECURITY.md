# Filepack security

> Status: core validation, adapters, Web handler, and browser client are
> implemented through D-034 M5B.

## Trust boundary

Browser input, file descriptors, file names, declared content types, byte
sizes, upload target URLs, and completion requests are untrusted. M1 direct
operations accept a trusted host actor, validate route input, authorize
operations, create object keys, and verify storage objects before readiness.
M4 adds the handler authentication and serialization boundary.

Storage credentials, object keys, and multipart session IDs never enter public
browser responses. Upload, part, and download targets are
temporary bearer capabilities, not file identity.

Handler download capabilities are single-purpose and object-bound. Only
`openDownload` may redeem them; the capability, not client input, selects the
object. Expired or unknown capabilities reveal no object metadata.

Local upload capability travels only in `x-filepack-upload-capability`, not in
the URL. Before accepting bytes, the handler requires the attempt to remain
active and the declared content type to match. Storage independently validates
capability binding and expiry.

Local multipart capabilities also bind the attempt object, session, part
number, exact expected size, content type, and expiry. S3/R2 part signatures
bind the provider session and part number. Only trusted server code can create,
complete, or abort a multipart session. Safe status exposes completed part
numbers only.

Control routes call the host auth hook exactly once. Capability transfer routes
do not call it. Handler JSON has fixed input fields and a 2 MiB body limit.
Unknown query fields are rejected. Safe error JSON never includes causes,
object keys, owner IDs, provider data, or credentials.

The host remains responsible for session security, CSRF protection, rate
limits, quotas, request logging, and deployment CORS policy.

The browser client keeps host control headers separate from target headers.
It accepts only known safe server error codes and does not expose unknown error
messages. A local XHR stop is not reported as an aborted attempt until the
authenticated server abort succeeds. Failed abort confirmation retains the
attempt ID for recovery and leaves expiry cleanup as the durable fallback.

Local storage hashes object keys into fixed filenames and publishes completed
objects atomically. Temporary files use create-exclusive, no-follow opens and
are removed after stream failure or a lost create race. Capabilities remain
only in process memory. Trusted sealing writes a zero-byte marker to a fresh
staging file, syncs it, and atomically replaces the exact hashed path. A
symlink at that path is replaced; its target is never followed.
Same-key publication, sealing, and deletion use shared in-process generation
coordination across local-adapter instances. A stream writes temporary bytes
without holding the lock, then rechecks generation and capability expiry in
the publication critical section. A seal or delete that occurred during the
stream makes publication fail.

S3-compatible upload signatures include `Content-Type` and
`If-None-Match: *`. Direct download signatures include the selected safe
disposition. Attachment remains default.
Multipart completion includes a create-only final-publication condition. Core
then inspects exact size and MIME before the record becomes ready.
Provider secret keys and authorization headers never enter target data.
Trusted sealing uses server credentials to overwrite the exact key with a
zero-byte marker. Browser capabilities cannot invoke this operation.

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
| Status / prepare / record parts   | Authenticated actor whose id owns the attempt                                                     |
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
bytes or establish that a declared MIME type is true. All download targets are
private. Attachment is default. Inline delivery requires an explicit request
and an exact configured safe media MIME type. SVG, HTML, PDF, Office, and
executable types remain attachment-only, so route approval alone cannot make
them active browser content.

Content sniffing, malware scanning, and a general policy engine remain deferred.
Hosts that need inline rendering for types outside the safe media allowlist own
the authenticated delivery, sanitization, CSP, and scanning boundary.

## v0 threat model

| Risk                                   | v0 posture                                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Disallowed declared type               | Prevent: route policy preflight plus signed content-type and completion metadata check                                    |
| Spoofed MIME / hostile bytes           | Mitigate: no content-truth claim; private delivery and safe inline allowlist                                              |
| Oversized direct PUT                   | Mitigate: preflight, provider metadata verification, deletion; host owns rate limits and quota                            |
| Modified route metadata                | Prevent: server-side Standard Schema validation before authorization and persisted parsed JSON only                       |
| Hostile or excessive route metadata    | Prevent: prototype-safe exact copy with depth, node-count, and UTF-8 encoded-size budgets                                 |
| Guessed file or attempt id             | Prevent: implementation must use cryptographically random opaque IDs; authorization still required                        |
| Another user's file access             | Prevent: authenticated owner default and explicit file-access hook                                                        |
| Expired/replayed upload target         | Prevent: short expiry, create-only PUT, and terminal marker retained through settlement                                   |
| Forged or conflicting part receipt     | Prevent: owner scope, strict part bounds, durable same-ETag idempotency, conflict rejection, provider validation          |
| Exposed provider multipart authority   | Prevent: public responses omit session IDs; completion and abort remain server-only                                       |
| Abandoned multipart storage cost       | Mitigate: attempt expiry, durable abort cleanup, provider lifecycle backup, and host quota                                |
| Arbitrary object key / overwrite       | Prevent: server-generated unique attempt key and signed `If-None-Match: *`                                                |
| Foreign completion / abort             | Prevent: attempt-owner authorization and terminal state checks                                                            |
| Malicious file name / header injection | Prevent: never interpolate raw names into headers; use safe attachment filename encoding and generated fallback           |
| Public bucket exposure                 | Host responsibility: Filepack issues no public target but cannot prove bucket policy is private                           |
| Storage credential leak                | Prevent: credentials remain server-side; targets are temporary capabilities only                                          |
| Signed target leak                     | Mitigate: short expiry, owner authorization before issue, no logging guidance; bearer leaks cannot be revoked generically |
| Arbitrary local object read            | Prevent: handler download capability selects one object; `openDownload` accepts no client object key                      |
| Abandoned-upload denial of service     | Mitigate: attempt expiry, orphan cleanup, and host rate limiting/quota                                                    |
| Cleanup worker crash                   | Mitigate: durable marker state, generation-bound deferral, expiring leases, and idempotent seal/delete recovery           |
| Record/object inconsistency            | Mitigate: atomic completion, durable cleanup, maintenance-only reconciliation, and bounded terminal retention             |
