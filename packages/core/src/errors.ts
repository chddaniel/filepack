/** Stable machine-readable Filepack failure code. */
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
  | "RANGE_NOT_SATISFIABLE"
  | "CLEANUP_LEASE_LOST"
  | "STORAGE_UNAVAILABLE"
  | "RECORD_STORE_UNAVAILABLE"
  | "INTERNAL_ERROR";

/** Trusted construction options for a Filepack error. */
export interface FilepackErrorOptions {
  /** Overrides the default retryability for trusted provider behavior. */
  readonly retryable?: boolean;
  /** Server-only underlying failure that must not enter client JSON. */
  readonly cause?: unknown;
}

const messages: Readonly<Record<FilepackErrorCode, string>> = {
  INVALID_CONFIGURATION: "Filepack configuration is invalid.",
  INVALID_REQUEST: "The request is invalid.",
  HTTP_ROUTE_NOT_FOUND: "The requested Filepack route does not exist.",
  METHOD_NOT_ALLOWED: "The request method is not allowed.",
  INVALID_ACTOR: "The authenticated actor is invalid.",
  UNAUTHENTICATED: "Authentication is required.",
  FORBIDDEN: "This operation is not allowed.",
  UNKNOWN_ROUTE: "The upload route does not exist.",
  INVALID_ROUTE_INPUT: "The upload route input is invalid.",
  INVALID_ROUTE_METADATA: "The parsed route metadata is invalid.",
  INVALID_FILE_DESCRIPTOR: "A file descriptor is invalid.",
  TOO_MANY_FILES: "The upload contains too many files.",
  FILE_TYPE_NOT_ALLOWED: "The declared file type is not allowed.",
  FILE_TOO_LARGE: "The declared file size exceeds the route limit.",
  FILE_NOT_FOUND: "The file is unavailable.",
  UPLOAD_ATTEMPT_NOT_FOUND: "The upload attempt is unavailable.",
  UPLOAD_ATTEMPT_ABORTED: "The upload attempt was aborted.",
  UPLOAD_ATTEMPT_FAILED: "The upload attempt failed.",
  UPLOAD_ATTEMPT_EXPIRED: "The upload attempt expired.",
  UPLOAD_CONFLICT: "The upload attempt is in a conflicting state.",
  UPLOAD_PART_INVALID: "A multipart upload part is invalid.",
  UPLOAD_PART_CONFLICT: "A multipart upload part conflicts with its receipt.",
  OBJECT_NOT_READY: "The uploaded object is not ready yet.",
  OBJECT_MISMATCH: "The uploaded object does not match the upload plan.",
  DOWNLOAD_UNAVAILABLE: "The download is unavailable.",
  RANGE_NOT_SATISFIABLE: "The requested byte range is not satisfiable.",
  CLEANUP_LEASE_LOST: "The cleanup lease is no longer active.",
  STORAGE_UNAVAILABLE: "Object storage is temporarily unavailable.",
  RECORD_STORE_UNAVAILABLE: "The file record store is temporarily unavailable.",
  INTERNAL_ERROR: "Filepack could not complete the operation.",
};

const retryableDefaults = new Set<FilepackErrorCode>([
  "OBJECT_NOT_READY",
  "STORAGE_UNAVAILABLE",
  "RECORD_STORE_UNAVAILABLE",
]);

/** Stable Filepack error with a safe message and retry guidance. */
export class FilepackError extends Error {
  /** Stable JavaScript error name. */
  readonly name = "FilepackError" as const;
  /** Machine-readable failure code. */
  readonly code: FilepackErrorCode;
  /** Whether callers may safely retry the failed operation. */
  readonly retryable: boolean;
  /** Server-only underlying failure. */
  override readonly cause?: unknown;

  /** Creates an error using the stable message and retry default for its code. */
  constructor(code: FilepackErrorCode, options: FilepackErrorOptions = {}) {
    super(messages[code], { cause: options.cause });
    this.code = code;
    this.retryable = options.retryable ?? retryableDefaults.has(code);
    this.cause = options.cause;
  }
}

/** Returns whether a value is a Filepack error. */
export function isFilepackError(value: unknown): value is FilepackError {
  return value instanceof FilepackError;
}

/** Converts an unknown adapter failure into a stable storage error. */
export function asStorageError(cause: unknown): FilepackError {
  return isFilepackError(cause)
    ? cause
    : new FilepackError("STORAGE_UNAVAILABLE", { cause });
}

/** Converts an unknown adapter failure into a stable record-store error. */
export function asRecordStoreError(cause: unknown): FilepackError {
  return isFilepackError(cause)
    ? cause
    : new FilepackError("RECORD_STORE_UNAVAILABLE", { cause });
}
