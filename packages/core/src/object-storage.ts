import type { IsoTimestamp, ObjectKey } from "./domain.js";
import type {
  DownloadContentRange,
  DownloadDelivery,
  DownloadRange,
} from "./download-policy.js";

export type {
  DownloadContentRange,
  DownloadDelivery,
  DownloadRange,
} from "./download-policy.js";

/** Short-lived direct or same-origin target for creating one object. */
export type PreparedUpload =
  | {
      /** Direct-to-storage target kind. */
      readonly kind: "direct";
      /** Short-lived signed object URL. */
      readonly url: string;
      /** Required create method. */
      readonly method: "PUT";
      /** Signed headers required by the object store. */
      readonly headers: Readonly<Record<string, string>>;
      /** Timestamp after which the signed target is invalid. */
      readonly expiresAt: IsoTimestamp;
    }
  | {
      /** Same-origin handler target kind. */
      readonly kind: "handler";
      /** Opaque capability bound to the prepared object transfer. */
      readonly capability: string;
      /** Timestamp after which the capability is invalid. */
      readonly expiresAt: IsoTimestamp;
    };

/** Trusted object properties read after transfer. */
export interface InspectedObject {
  /** Stored object size in bytes. */
  readonly size: number;
  /** Stored MIME type, or `null` when unavailable. */
  readonly contentType: string | null;
}

/** Short-lived direct or same-origin target for downloading one object. */
export type PreparedDownload =
  | {
      /** Direct-from-storage target kind. */
      readonly kind: "direct";
      /** Short-lived signed attachment URL. */
      readonly url: string;
      /** Required download method. */
      readonly method: "GET";
      /** Delivery mode encoded into the signed response disposition. */
      readonly delivery: DownloadDelivery;
      /** Timestamp after which the signed target is invalid. */
      readonly expiresAt: IsoTimestamp;
    }
  | {
      /** Same-origin handler target kind. */
      readonly kind: "handler";
      /** Opaque capability bound to the prepared object download. */
      readonly capability: string;
      /** Delivery mode bound to the opaque capability. */
      readonly delivery: DownloadDelivery;
      /** Timestamp after which the capability is invalid. */
      readonly expiresAt: IsoTimestamp;
    };

/** Stream and verified metadata returned by handler download redemption. */
export interface DownloadBody {
  /** Web byte stream for the protected file or selected byte range. */
  readonly body: ReadableStream<Uint8Array>;
  /** Response body size in bytes. */
  readonly size: number;
  /** Stored MIME type, or `null` when unavailable. */
  readonly contentType: string | null;
  /** Delivery mode bound to the redeemed capability. */
  readonly delivery: DownloadDelivery;
  /** Present only when response contains a partial byte range. */
  readonly contentRange?: DownloadContentRange;
}

/** Trusted multipart part geometry used when preparing a transfer target. */
export interface MultipartPartInput {
  /** One-based part number. */
  readonly partNumber: number;
  /** Exact byte size required for this part. */
  readonly expectedSize: number;
}

/** Internal direct or handler target for one multipart part. */
export type PreparedMultipartPart =
  | {
      /** One-based part number. */
      readonly partNumber: number;
      /** Direct-to-storage target kind. */
      readonly kind: "direct";
      /** Short-lived signed part URL. */
      readonly url: string;
      /** Required transfer method. */
      readonly method: "PUT";
      /** Signed headers required by the object store. */
      readonly headers: Readonly<Record<string, string>>;
      /** Timestamp after which the target is invalid. */
      readonly expiresAt: IsoTimestamp;
    }
  | {
      /** One-based part number. */
      readonly partNumber: number;
      /** Same-origin handler target kind. */
      readonly kind: "handler";
      /** Opaque capability bound to this exact part transfer. */
      readonly capability: string;
      /** Timestamp after which the capability is invalid. */
      readonly expiresAt: IsoTimestamp;
    };

/** Purpose-level provider-native multipart storage capability. */
export interface MultipartObjectStorage {
  /** Creates one incomplete multipart session for a trusted object key. */
  createMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly contentType: string;
  }): Promise<{ readonly sessionId: string }>;

  /** Prepares bounded short-lived targets for selected parts. */
  prepareMultipartParts(input: {
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
    readonly parts: readonly MultipartPartInput[];
    readonly expiresAt: IsoTimestamp;
  }): Promise<readonly PreparedMultipartPart[]>;

  /** Redeems one handler capability and persists an exact-size part. */
  writeMultipartPart(input: {
    readonly capability: string;
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
    readonly partNumber: number;
    readonly contentType: string;
    readonly body: ReadableStream<Uint8Array>;
  }): Promise<{ readonly etag: string }>;

  /**
   * Publishes one object from ordered, provider-validated part receipts.
   * A terminal provider publication race must throw `UPLOAD_ATTEMPT_FAILED`.
   */
  completeMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
    readonly parts: readonly {
      readonly partNumber: number;
      readonly etag: string;
    }[];
  }): Promise<void>;

  /** Idempotently removes one incomplete multipart session. */
  abortMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
  }): Promise<void>;
}

/** Purpose-level Web-standard boundary for object storage. */
export interface ObjectStorage {
  /** Optional provider-native multipart capability. */
  readonly multipart?: MultipartObjectStorage;
  /** Prepares a create-only upload bound to a server-generated object key. */
  prepareUpload(input: {
    readonly objectKey: ObjectKey;
    readonly contentType: string;
    readonly expiresAt: IsoTimestamp;
  }): Promise<PreparedUpload>;

  /** Redeems a same-origin upload capability and writes one object. */
  writeObject(input: {
    readonly capability: string;
    readonly contentType: string;
    readonly body: ReadableStream<Uint8Array>;
  }): Promise<void>;

  /** Reads trusted object properties for completion verification. */
  inspectObject(input: {
    readonly objectKey: ObjectKey;
  }): Promise<InspectedObject | null>;

  /** Prepares a short-lived private download with attachment default. */
  prepareDownload(input: {
    readonly objectKey: ObjectKey;
    readonly contentDisposition: string;
    readonly delivery?: DownloadDelivery;
    readonly expiresAt: IsoTimestamp;
  }): Promise<PreparedDownload>;

  /** Redeems a same-origin download capability into a Web byte stream. */
  openDownload(input: {
    readonly capability: string;
    readonly range?: DownloadRange;
  }): Promise<DownloadBody | null>;

  /** Replaces or creates an object with a trusted zero-byte terminal marker. */
  sealObject(input: { readonly objectKey: ObjectKey }): Promise<void>;

  /** Deletes an object idempotently. */
  deleteObject(input: { readonly objectKey: ObjectKey }): Promise<void>;
}
