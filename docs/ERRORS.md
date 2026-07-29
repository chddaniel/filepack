# Filepack errors and recovery

> Status: public M1 errors approved in D-020 and implemented in M1. HTTP mapping
> and handler JSON remain M4 work.

Every expected failure is a `FilepackError` with stable machine-readable code,
safe message, retryability, and server-only underlying cause. Handler JSON and
browser client errors never expose provider credentials, raw storage responses,
or internal object keys.

## Public contract

```ts
export type FilepackErrorCode =
  | "INVALID_CONFIGURATION"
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

## Recovery behavior

| Case                                    | Contract                                                    |
| --------------------------------------- | ----------------------------------------------------------- |
| Repeat successful completion            | Return same ready record                                    |
| Repeat abort/delete                     | Succeed without changing final outcome                      |
| PUT returns `412`                       | Complete to verify first successful create; never overwrite |
| Object temporarily absent at completion | Retryable while attempt remains active                      |
| Expired, failed, or aborted attempt     | Terminal; create new plan                                   |
| Storage sealing fails                   | Terminal state remains durable; cleanup retries sealing     |
| Marker deferral fails                   | Lease expires; a later worker reseals and retries deferral  |
| Storage deletion fails                  | Marker remains durable; cleanup retries after lease expiry  |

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
