/**
 * Framework-neutral Filepack lifecycle and adapter contracts.
 *
 * The public surface contains route definitions, the direct server lifecycle
 * API, stable errors, and the purpose-level storage and record-store contracts.
 *
 * @module
 */

export {
  createFilepack,
  type FilepackApi,
  type FilepackConfig,
  type MultipartOptions,
  type UploadPlan,
  type UploadStatus,
} from "./filepack.js";
export {
  type AuthHook,
  type FilepackHandler,
  type FilepackHandlerOptions,
} from "./handler.js";
export {
  type ActiveUploadAttempt,
  type AttemptForCompletion,
  type DeletedFileRecord,
  type FileAction,
  type FileId,
  type FilepackActor,
  type FilepackFile,
  type FileRecord,
  type IsoTimestamp,
  type JsonPrimitive,
  type JsonValue,
  type MultipartActiveUploadAttempt,
  type MultipartPartReceipt,
  type ObjectCleanupTarget,
  type ObjectKey,
  type PendingFileRecord,
  type ReadyFileRecord,
  type SingleActiveUploadAttempt,
  type TerminalAttemptStatus,
  type TerminalFileRecord,
  type UploadAttemptId,
  type UploadFileDescriptor,
} from "./domain.js";
export {
  FilepackError,
  isFilepackError,
  type FilepackErrorCode,
  type FilepackErrorOptions,
} from "./errors.js";
export {
  type FileRecordStore,
  type ObjectCleanupClaim,
  type ReadyFilePage,
} from "./file-record-store.js";
export { DEFAULT_INLINE_CONTENT_TYPES } from "./download-policy.js";
export {
  type DownloadContentRange,
  type DownloadDelivery,
  type DownloadRange,
  type DownloadBody,
  type InspectedObject,
  type ObjectStorage,
  type MultipartObjectStorage,
  type MultipartPartInput,
  type PreparedMultipartPart,
  type PreparedDownload,
  type PreparedUpload,
} from "./object-storage.js";
export {
  route,
  type AnyUploadRoute,
  type FilepackRouter,
  type FilepackSchema,
  type RouteInput,
  type UploadRoute,
} from "./routes.js";
export { type UploadPartTarget, type UploadTarget } from "./targets.js";
