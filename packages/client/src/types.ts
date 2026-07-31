import type {
  FilepackErrorCode,
  FilepackFile,
  FilepackRouter,
  RouteInput,
} from "@filepack/core";

/** Browser file or explicitly named Blob accepted by Filepack uploads. */
export type UploadSource =
  | File
  | { readonly blob: Blob; readonly name: string };

/** Client-owned upload phase reported through progress events. */
export type UploadProgressPhase =
  | "planning"
  | "uploading"
  | "recording"
  | "completing"
  | "paused"
  | "aborting"
  | "completed"
  | "aborted"
  | "failed";

/** Progress for one input file in an upload task. */
export interface UploadProgressEvent {
  /** Zero-based input position preserved by the result array. */
  readonly index: number;
  /** Original source supplied by the caller. */
  readonly source: UploadSource;
  /** Server attempt identity once planning or recovery succeeds. */
  readonly attemptId?: string;
  /** Current client orchestration phase. */
  readonly phase: UploadProgressPhase;
  /** Greatest observed transferred bytes, clamped to total size. */
  readonly transferredBytes: number;
  /** Bytes covered by durable part receipts or final completion. */
  readonly confirmedBytes: number;
  /** Declared source size. */
  readonly totalBytes: number;
  /** Transferred percentage from 0 through 100. */
  readonly percentage: number;
}

/** Stable client-owned error codes in addition to server Filepack codes. */
export type FilepackClientErrorCode =
  | FilepackErrorCode
  | "INVALID_CLIENT_CONFIGURATION"
  | "INVALID_UPLOAD_SOURCE"
  | "CLIENT_NETWORK_ERROR"
  | "CLIENT_PROTOCOL_ERROR"
  | "UPLOAD_TRANSFER_FAILED"
  | "UPLOAD_PART_ETAG_MISSING"
  | "UPLOAD_CANCELLED"
  | "UPLOAD_ABORT_UNCONFIRMED"
  | "UPLOAD_RESUME_UNSUPPORTED";

/** Construction options for a browser-safe Filepack client error. */
export interface FilepackClientErrorOptions {
  /** Whether retrying the failed operation may succeed. */
  readonly retryable?: boolean;
  /** Local underlying failure. Never sent to the server. */
  readonly cause?: unknown;
}

/** Stable browser-client failure with safe retry guidance. */
export class FilepackClientError extends Error {
  /** Stable JavaScript error name. */
  readonly name = "FilepackClientError" as const;
  /** Machine-readable client or server error code. */
  readonly code: FilepackClientErrorCode;
  /** Whether the failed operation may be retried. */
  readonly retryable: boolean;
  /** Local underlying failure. */
  override readonly cause?: unknown;

  /** Creates a client error from a stable code and safe options. */
  constructor(
    code: FilepackClientErrorCode,
    options: FilepackClientErrorOptions = {},
  ) {
    super(clientErrorMessage(code), { cause: options.cause });
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.cause = options.cause;
  }
}

/** Successful, failed, or settled-cancellation result for one input source. */
export type UploadResult =
  | {
      readonly status: "completed";
      readonly source: UploadSource;
      readonly attemptId: string;
      readonly file: FilepackFile;
    }
  | {
      readonly status: "aborted";
      readonly source: UploadSource;
      readonly attemptId: string;
    }
  | {
      readonly status: "failed";
      readonly source: UploadSource;
      readonly attemptId?: string;
      readonly error: FilepackClientError;
    };

/** Running upload operation with pause, resume, cancellation, and final result. */
export interface UploadTask {
  /** Resolves once every input has one ordered terminal result. */
  readonly result: Promise<readonly UploadResult[]>;
  /** Stops active XHR transfers while preserving server attempts. */
  pause(): void;
  /** Continues paused work from server-confirmed boundaries. */
  resume(): void;
  /** Stops active XHR transfers and aborts all known incomplete attempts. */
  cancel(): void;
}

/** Headers added only to authenticated Filepack control requests. */
export type ControlHeaders =
  | HeadersInit
  | (() => HeadersInit | Promise<HeadersInit>);

/** Browser dependencies and bounded orchestration options. */
export interface FilepackClientOptions {
  /** Same-origin Filepack Web handler base path. */
  readonly basePath?: string;
  /** Maximum files transferred at once. Defaults to 3. */
  readonly maxConcurrentFiles?: number;
  /** Maximum multipart parts transferred at once across one task. Defaults to 4. */
  readonly maxConcurrentParts?: number;
  /** Static or lazily refreshed headers used only by control requests. */
  readonly controlHeaders?: ControlHeaders;
  /** Optional browser fetch seam for tests or custom runtimes. */
  readonly controlFetch?: typeof globalThis.fetch;
  /** Optional XMLHttpRequest factory for tests or custom browser runtimes. */
  readonly xhrFactory?: () => XMLHttpRequest;
}

/** Shared optional controls for new and recovered upload tasks. */
export interface UploadTaskOptions {
  /** Cancels the task when aborted. */
  readonly signal?: AbortSignal;
  /** Receives progress for each file. */
  readonly onProgress?: (event: UploadProgressEvent) => void;
}

type RouteName<TRouter extends FilepackRouter> = keyof TRouter & string;

/** Typed input for a new multi-file upload. */
export type UploadInput<
  TRouter extends FilepackRouter,
  TRoute extends RouteName<TRouter>,
> = UploadTaskOptions &
  (RouteInput<TRouter[TRoute]> extends undefined
    ? {
        readonly route: TRoute;
        readonly input?: undefined;
        readonly files: readonly UploadSource[];
      }
    : {
        readonly route: TRoute;
        readonly input: RouteInput<TRouter[TRoute]>;
        readonly files: readonly UploadSource[];
      });

/** Input for resuming one durable multipart attempt. */
export interface ResumeUploadInput extends UploadTaskOptions {
  /** Existing server upload attempt identity. */
  readonly attemptId: string;
  /** Original file or named Blob supplied again by the caller. */
  readonly file: UploadSource;
}

/** Type-safe headless Filepack browser client. */
export interface FilepackClient<TRouter extends FilepackRouter> {
  /** Plans and starts one ordered batch of files for a typed route. */
  upload<TRoute extends RouteName<TRouter>>(
    input: UploadInput<TRouter, TRoute>,
  ): UploadTask;
  /** Resumes one active multipart attempt from durable completed parts. */
  resumeUpload(input: ResumeUploadInput): UploadTask;
}

function clientErrorMessage(code: FilepackClientErrorCode): string {
  const messages: Partial<Record<FilepackClientErrorCode, string>> = {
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
    CLEANUP_LEASE_LOST: "The cleanup lease is no longer active.",
    STORAGE_UNAVAILABLE: "Object storage is temporarily unavailable.",
    RECORD_STORE_UNAVAILABLE:
      "The file record store is temporarily unavailable.",
    INTERNAL_ERROR: "Filepack could not complete the operation.",
    INVALID_CLIENT_CONFIGURATION: "Filepack client configuration is invalid.",
    INVALID_UPLOAD_SOURCE: "An upload source is invalid.",
    CLIENT_NETWORK_ERROR: "The Filepack request could not reach the server.",
    CLIENT_PROTOCOL_ERROR: "The Filepack server response is invalid.",
    UPLOAD_TRANSFER_FAILED: "The upload transfer failed.",
    UPLOAD_PART_ETAG_MISSING:
      "The uploaded part response did not expose a valid ETag.",
    UPLOAD_CANCELLED: "The upload was cancelled before server abort.",
    UPLOAD_ABORT_UNCONFIRMED:
      "The upload stopped locally, but server abort was not confirmed.",
    UPLOAD_RESUME_UNSUPPORTED:
      "This upload attempt does not support reload recovery.",
  };
  return messages[code] ?? "Filepack could not complete the upload.";
}
