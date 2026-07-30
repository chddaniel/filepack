# Filepack errors and recovery

> Status: stable errors and HTTP mapping are implemented through D-032 M5A.

Every expected failure is a `FilepackError` with stable machine-readable code,
safe message, retryability, and server-only underlying cause. Handler JSON and
browser client errors never expose provider credentials, raw storage responses,
or internal object keys.

## Public contract

```ts
export type FilepackErrorCode =
  | "INVALID_CONFIGURATION"
  | "INVALID_REQUEST"
  | "HTTP_ROUTE_NOT_FOUND"
  | "METHOD_NOT_ALLOWED"
  | "INVALID_ACTOR"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "UNKNOWN_ROUTE"
  | "INVALID_ROUTE_INPUT"
  | "INVALID_ROUTE_METADATA"
  | "INVALID_FILE_DESCRIPTOR"
  | "TOO_MANY_FILES"
  | "FILE_TYPE_NOT_ALLOWED"
  | "FILE_TOO_LARGE"
  | "FILE_NOT_FOUND"
  | "UPLOAD_ATTEMPT_NOT_FOUND"
  | "UPLOAD_ATTEMPT_ABORTED"
  | "UPLOAD_ATTEMPT_FAILED"
  | "UPLOAD_ATTEMPT_EXPIRED"
  | "UPLOAD_CONFLICT"
  | "UPLOAD_PART_INVALID"
  | "UPLOAD_PART_CONFLICT"
  | "OBJECT_NOT_READY"
  | "OBJECT_MISMATCH"
  | "DOWNLOAD_UNAVAILABLE"
  | "CLEANUP_LEASE_LOST"
  | "STORAGE_UNAVAILABLE"
  | "RECORD_STORE_UNAVAILABLE"
  | "INTERNAL_ERROR";

export interface FilepackErrorOptions {
  readonly retryable?: boolean;
  readonly cause?: unknown;
}

export declare class FilepackError extends Error {
  readonly name: "FilepackError";
  readonly code: FilepackErrorCode;
  readonly retryable: boolean;
  readonly cause?: unknown;

  constructor(code: FilepackErrorCode, options?: FilepackErrorOptions);
}

export function isFilepackError(value: unknown): value is FilepackError;
```

Safe messages derive from the error code. The constructor accepts no custom
public message. `cause` is server-only and never enters handler JSON.

These codes default to retryable:

- `OBJECT_NOT_READY`
- `STORAGE_UNAVAILABLE`
- `RECORD_STORE_UNAVAILABLE`

All other codes default to non-retryable. Trusted core code may override the
default only when the same code can represent either temporary or permanent
provider behavior.

## HTTP mapping

| Status | Codes                                                                                      |
| ------ | ------------------------------------------------------------------------------------------ |
| 400    | `INVALID_REQUEST`, invalid route input/metadata, invalid descriptors/parts, too many files |
| 401    | `UNAUTHENTICATED`, `INVALID_ACTOR`                                                         |
| 403    | `FORBIDDEN`                                                                                |
| 404    | HTTP route, upload route, file, attempt, or download unavailable                           |
| 405    | `METHOD_NOT_ALLOWED`, with `Allow`                                                         |
| 409    | terminal/conflicting attempt or part, object not ready, cleanup lease lost                 |
| 410    | `UPLOAD_ATTEMPT_EXPIRED`                                                                   |
| 413    | `FILE_TOO_LARGE`                                                                           |
| 415    | `FILE_TYPE_NOT_ALLOWED`                                                                    |
| 422    | `OBJECT_MISMATCH`                                                                          |
| 503    | storage or record store unavailable                                                        |
| 500    | invalid configuration or internal error                                                    |

Handler JSON includes only `code`, safe `message`, and `retryable`. It never
serializes `cause` or trusted record/storage fields.

## Recovery behavior

| Case                                        | Contract                                                    |
| ------------------------------------------- | ----------------------------------------------------------- |
| Repeat successful completion                | Return same ready record                                    |
| Repeat abort/delete                         | Succeed without changing final outcome                      |
| PUT returns `412`                           | Complete to verify first successful create; never overwrite |
| Repeat part receipt with same ETag          | Succeed and return the same completed-part state            |
| Repeat part receipt with another ETag       | Return `UPLOAD_PART_CONFLICT`; keep first durable receipt   |
| Resume after control-response loss          | Read status, prepare only missing parts, and continue       |
| Object temporarily absent after single PUT  | Retryable while attempt remains active                      |
| Object absent after multipart completion    | Fail and settle the attempt; require a new upload plan      |
| Multipart completion returns provider `409` | Fail and settle the attempt; require a new upload plan      |
| Multipart completion returns provider `412` | Abort the losing session, then inspect the existing key     |
| Expired, failed, or aborted attempt         | Terminal; create new plan                                   |
| Storage sealing fails                       | Terminal state remains durable; cleanup retries sealing     |
| Marker deferral fails                       | Lease expires; a later worker reseals and retries deferral  |
| Storage deletion fails                      | Marker remains durable; cleanup retries after lease expiry  |

An expiry reaper atomically claims stale attempts, terminates them, and
enqueues possible objects for durable cleanup. Failed, aborted, expired, and
deleted records produce the same leased cleanup work. A worker first calls
idempotent trusted sealing. Before `deleteAfter`, it durably records the marker
and releases only its matching lease generation. At or after `deleteAfter`, it
deletes and acknowledges the marker. An expired lease makes either phase
reclaimable after failure or crash.

Trusted reconciliation traverses ready records through a maintenance-only
cursor and detects records whose object is absent. This traversal never
broadens owner-scoped application listing. Automation cadence and operator
tooling remain implementation decisions.
