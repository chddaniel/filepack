import type { IsoTimestamp, ObjectKey } from "./domain.js";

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
      /** Timestamp after which the signed target is invalid. */
      readonly expiresAt: IsoTimestamp;
    }
  | {
      /** Same-origin handler target kind. */
      readonly kind: "handler";
      /** Opaque capability bound to the prepared object download. */
      readonly capability: string;
      /** Timestamp after which the capability is invalid. */
      readonly expiresAt: IsoTimestamp;
    };

/** Stream and verified metadata returned by handler download redemption. */
export interface DownloadBody {
  /** Web byte stream for the protected attachment. */
  readonly body: ReadableStream<Uint8Array>;
  /** Object size in bytes. */
  readonly size: number;
  /** Stored MIME type, or `null` when unavailable. */
  readonly contentType: string | null;
}

/** Purpose-level Web-standard boundary for object storage. */
export interface ObjectStorage {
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

  /** Prepares a short-lived attachment-only download. */
  prepareDownload(input: {
    readonly objectKey: ObjectKey;
    readonly contentDisposition: string;
    readonly expiresAt: IsoTimestamp;
  }): Promise<PreparedDownload>;

  /** Redeems a same-origin download capability into a Web byte stream. */
  openDownload(input: {
    readonly capability: string;
  }): Promise<DownloadBody | null>;

  /** Replaces or creates an object with a trusted zero-byte terminal marker. */
  sealObject(input: { readonly objectKey: ObjectKey }): Promise<void>;

  /** Deletes an object idempotently. */
  deleteObject(input: { readonly objectKey: ObjectKey }): Promise<void>;
}
