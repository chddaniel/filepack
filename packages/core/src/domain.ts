/** Opaque stable identifier for a file record. */
export type FileId = string;

/** Opaque stable identifier for one upload attempt. */
export type UploadAttemptId = string;

/** Server-generated storage key for file bytes. */
export type ObjectKey = string;

/** UTC ISO 8601 timestamp produced by trusted server code. */
export type IsoTimestamp = string;

/** Primitive value supported by JSON. */
export type JsonPrimitive = string | number | boolean | null;

/** Recursively JSON-compatible value persisted as route metadata. */
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** Authenticated host actor supplied to Filepack server operations. */
export interface FilepackActor {
  /** Stable host-owned actor identifier used to derive ownership. */
  readonly id: string;
  /** Additional trusted host authentication fields. */
  readonly [key: string]: unknown;
}

/** Client-declared file properties validated before an upload plan is created. */
export interface UploadFileDescriptor {
  /** Original client file name retained as metadata only. */
  readonly name: string;
  /** Client-declared concrete MIME type validated against the route. */
  readonly type: string;
  /** Client-declared byte size validated against the route. */
  readonly size: number;
}

/** Protected action evaluated by the global file authorization hook. */
export type FileAction = "readMetadata" | "download" | "delete";

/** File record created before object transfer completes. */
export interface PendingFileRecord {
  /** Stable file identifier. */
  readonly id: FileId;
  /** Owner derived from the authenticated actor. */
  readonly ownerId: string;
  /** Upload route that created the record. */
  readonly route: string;
  /** Current pending lifecycle state. */
  readonly status: "pending";
  /** Original client file name retained as metadata. */
  readonly name: string;
  /** MIME type declared before transfer. */
  readonly declaredContentType: string;
  /** Byte size declared before transfer. */
  readonly declaredSize: number;
  /** JSON-compatible output parsed from route input. */
  readonly routeMetadata: JsonValue;
  /** Record creation timestamp. */
  readonly createdAt: IsoTimestamp;
  /** Last lifecycle update timestamp. */
  readonly updatedAt: IsoTimestamp;
}

/** Verified file record available to authorized application operations. */
export interface ReadyFileRecord {
  /** Stable file identifier. */
  readonly id: FileId;
  /** Owner derived from the authenticated actor. */
  readonly ownerId: string;
  /** Upload route that created the record. */
  readonly route: string;
  /** Current ready lifecycle state. */
  readonly status: "ready";
  /** Original client file name retained as metadata. */
  readonly name: string;
  /** MIME type verified from object storage. */
  readonly contentType: string;
  /** Byte size verified from object storage. */
  readonly size: number;
  /** JSON-compatible output parsed from route input. */
  readonly routeMetadata: JsonValue;
  /** Server-generated key of the verified object. */
  readonly objectKey: ObjectKey;
  /** Record creation timestamp. */
  readonly createdAt: IsoTimestamp;
  /** Last lifecycle update timestamp. */
  readonly updatedAt: IsoTimestamp;
  /** Timestamp when the record atomically became ready. */
  readonly readyAt: IsoTimestamp;
}

/** File record whose upload ended without becoming ready. */
export interface TerminalFileRecord {
  /** Stable file identifier. */
  readonly id: FileId;
  /** Owner derived from the authenticated actor. */
  readonly ownerId: string;
  /** Upload route that created the record. */
  readonly route: string;
  /** Terminal lifecycle outcome. */
  readonly status: "failed" | "aborted" | "expired";
  /** Original client file name retained as metadata. */
  readonly name: string;
  /** MIME type declared before transfer. */
  readonly declaredContentType: string;
  /** Byte size declared before transfer. */
  readonly declaredSize: number;
  /** JSON-compatible output parsed from route input. */
  readonly routeMetadata: JsonValue;
  /** Record creation timestamp. */
  readonly createdAt: IsoTimestamp;
  /** Last lifecycle update timestamp. */
  readonly updatedAt: IsoTimestamp;
  /** Timestamp when the upload became terminal. */
  readonly terminatedAt: IsoTimestamp;
}

/** Tombstone retained after a ready file is deleted. */
export interface DeletedFileRecord {
  /** Stable file identifier. */
  readonly id: FileId;
  /** Owner derived from the authenticated actor. */
  readonly ownerId: string;
  /** Upload route that created the record. */
  readonly route: string;
  /** Current deleted lifecycle state. */
  readonly status: "deleted";
  /** Original client file name retained as metadata. */
  readonly name: string;
  /** MIME type verified from object storage. */
  readonly contentType: string;
  /** Byte size verified from object storage. */
  readonly size: number;
  /** JSON-compatible output parsed from route input. */
  readonly routeMetadata: JsonValue;
  /** Server-generated key queued for cleanup. */
  readonly objectKey: ObjectKey;
  /** Record creation timestamp. */
  readonly createdAt: IsoTimestamp;
  /** Last lifecycle update timestamp. */
  readonly updatedAt: IsoTimestamp;
  /** Timestamp when the record became ready. */
  readonly readyAt: IsoTimestamp;
  /** Timestamp when the ready record was deleted. */
  readonly deletedAt: IsoTimestamp;
}

/** Durable file record in any lifecycle state. */
export type FileRecord =
  | PendingFileRecord
  | ReadyFileRecord
  | TerminalFileRecord
  | DeletedFileRecord;

/** Safe ready-file representation returned to application callers. */
export interface FilepackFile {
  /** Stable file identifier. */
  readonly id: FileId;
  /** Upload route that created the file. */
  readonly route: string;
  /** Original file name retained as metadata. */
  readonly name: string;
  /** Verified object MIME type. */
  readonly contentType: string;
  /** Verified object byte size. */
  readonly size: number;
  /** JSON-compatible output parsed from route input. */
  readonly routeMetadata: JsonValue;
  /** Record creation timestamp. */
  readonly createdAt: IsoTimestamp;
  /** Timestamp when the file became ready. */
  readonly readyAt: IsoTimestamp;
}

/** Durable receipt for one completed multipart part. */
export interface MultipartPartReceipt {
  /** One-based part number. */
  readonly partNumber: number;
  /** Opaque storage receipt used for final multipart completion. */
  readonly etag: string;
}

interface ActiveUploadAttemptBase {
  /** Stable upload attempt identifier. */
  readonly id: UploadAttemptId;
  /** Pending file record associated with this attempt. */
  readonly fileId: FileId;
  /** Owner derived from the authenticated actor. */
  readonly ownerId: string;
  /** Current active attempt state. */
  readonly status: "active";
  /** Server-generated key reserved for this transfer. */
  readonly objectKey: ObjectKey;
  /** MIME type that completion must verify. */
  readonly expectedContentType: string;
  /** Byte size that completion must verify. */
  readonly expectedSize: number;
  /** Attempt creation timestamp. */
  readonly createdAt: IsoTimestamp;
  /** Timestamp after which completion must fail. */
  readonly expiresAt: IsoTimestamp;
  /** Earliest time when the terminal object marker may be deleted. */
  readonly deleteAfter: IsoTimestamp;
}

/** Active upload attempt that uses one create-only object PUT. */
export interface SingleActiveUploadAttempt extends ActiveUploadAttemptBase {
  /** Single-request transfer discriminator. */
  readonly transferKind: "single";
}

/** Active upload attempt that resumes at completed-part boundaries. */
export interface MultipartActiveUploadAttempt extends ActiveUploadAttemptBase {
  /** Multipart transfer discriminator. */
  readonly transferKind: "multipart";
  /** Effective byte size of every non-final part. */
  readonly partSize: number;
  /** Fixed number of parts required for completion. */
  readonly partCount: number;
  /** Opaque provider session identifier attached by trusted server code. */
  readonly multipartSessionId?: string;
  /** Durable completed-part receipts in ascending part order. */
  readonly completedParts: readonly MultipartPartReceipt[];
}

/** Active single-request or multipart upload attempt. */
export type ActiveUploadAttempt =
  | SingleActiveUploadAttempt
  | MultipartActiveUploadAttempt;

/** Durable object-cleanup target created by a lifecycle transition. */
export interface ObjectCleanupTarget {
  /** Server-generated key whose terminal marker is managed. */
  readonly objectKey: ObjectKey;
  /** Lifecycle transition that enqueued cleanup. */
  readonly reason:
    | "upload_failed"
    | "upload_aborted"
    | "upload_expired"
    | "file_deleted";
  /** Earliest time when the terminal marker may be deleted. */
  readonly deleteAfter: IsoTimestamp;
  /** Opaque incomplete multipart session to abort before object settlement. */
  readonly multipartSessionId?: string;
}

/** Terminal state of an upload attempt. */
export type TerminalAttemptStatus = "failed" | "aborted" | "expired";

/** Owner-scoped semantic result used when completing an upload attempt. */
export type AttemptForCompletion =
  | { readonly state: "active"; readonly attempt: ActiveUploadAttempt }
  | { readonly state: "completed"; readonly file: ReadyFileRecord }
  | {
      readonly state: "terminal";
      readonly status: TerminalAttemptStatus;
      readonly cleanup: ObjectCleanupTarget;
    }
  | null;

/** Projects a server record into the safe application file representation. */
export function toFilepackFile(file: ReadyFileRecord): FilepackFile {
  return {
    id: file.id,
    route: file.route,
    name: file.name,
    contentType: file.contentType,
    size: file.size,
    routeMetadata: file.routeMetadata,
    createdAt: file.createdAt,
    readyAt: file.readyAt,
  };
}
