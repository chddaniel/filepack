import type { IsoTimestamp, UploadAttemptId } from "./domain.js";
import { FilepackError } from "./errors.js";
import type {
  DownloadDelivery,
  PreparedDownload,
  PreparedMultipartPart,
  PreparedUpload,
} from "./object-storage.js";

/** Default same-origin base path used by Filepack handler targets. */
export const DEFAULT_BASE_PATH = "/api/filepack";

/** Header carrying the local upload capability to the Web handler. */
export const UPLOAD_CAPABILITY_HEADER = "x-filepack-upload-capability";

/** Browser-ready PUT target returned for an upload attempt. */
export type UploadTarget =
  | {
      /** Single-request transfer discriminator. */
      readonly kind: "single";
      /** Direct or same-origin relative PUT URL. */
      readonly url: string;
      /** Required upload method. */
      readonly method: "PUT";
      /** Headers the browser must include during object transfer. */
      readonly headers: Readonly<Record<string, string>>;
      /** Timestamp after which the target must not be used. */
      readonly expiresAt: IsoTimestamp;
    }
  | {
      /** Multipart transfer discriminator. */
      readonly kind: "multipart";
      /** Effective byte size of every non-final part. */
      readonly partSize: number;
      /** Fixed number of parts required for completion. */
      readonly partCount: number;
      /** Timestamp after which the multipart attempt expires. */
      readonly expiresAt: IsoTimestamp;
    };

/** Browser-ready PUT target for one multipart part. */
export interface UploadPartTarget {
  /** One-based part number. */
  readonly partNumber: number;
  /** Direct or same-origin relative PUT URL. */
  readonly url: string;
  /** Required upload method. */
  readonly method: "PUT";
  /** Headers required during part transfer. */
  readonly headers: Readonly<Record<string, string>>;
  /** Timestamp after which the target must not be used. */
  readonly expiresAt: IsoTimestamp;
}

/** Normalizes a configured same-origin Filepack base path. */
export function normalizeBasePath(basePath: string | undefined): string {
  const value = basePath ?? DEFAULT_BASE_PATH;
  if (typeof value !== "string" || value.includes("?") || value.includes("#")) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }

  const normalized = `/${value.split("/").filter(Boolean).join("/")}`;
  if (normalized === "/") {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  return normalized;
}

/** Projects an adapter upload target into the public upload-plan shape. */
export function serializeUploadTarget(
  prepared: PreparedUpload,
  attemptId: UploadAttemptId,
  basePath: string,
): UploadTarget {
  if (prepared.kind === "direct") {
    return {
      kind: "single",
      url: prepared.url,
      method: "PUT",
      headers: prepared.headers,
      expiresAt: prepared.expiresAt,
    };
  }

  if (prepared.capability.length === 0) {
    throw new FilepackError("STORAGE_UNAVAILABLE");
  }

  return {
    kind: "single",
    url: `${basePath}/uploads/${encodeURIComponent(attemptId)}/content`,
    method: "PUT",
    headers: { [UPLOAD_CAPABILITY_HEADER]: prepared.capability },
    expiresAt: prepared.expiresAt,
  };
}

/** Projects one internal multipart target into its browser-safe shape. */
export function serializeUploadPartTarget(
  prepared: PreparedMultipartPart,
  attemptId: UploadAttemptId,
  basePath: string,
): UploadPartTarget {
  if (prepared.kind === "direct") {
    return {
      partNumber: prepared.partNumber,
      url: prepared.url,
      method: "PUT",
      headers: prepared.headers,
      expiresAt: prepared.expiresAt,
    };
  }
  if (prepared.capability.length === 0) {
    throw new FilepackError("STORAGE_UNAVAILABLE");
  }
  return {
    partNumber: prepared.partNumber,
    url: `${basePath}/uploads/${encodeURIComponent(attemptId)}/parts/${prepared.partNumber}/content`,
    method: "PUT",
    headers: { [UPLOAD_CAPABILITY_HEADER]: prepared.capability },
    expiresAt: prepared.expiresAt,
  };
}

/** Projects an adapter download target into the public download shape. */
export function serializeDownloadTarget(
  prepared: PreparedDownload,
  basePath: string,
): {
  readonly url: string;
  readonly expiresAt: IsoTimestamp;
  readonly delivery: DownloadDelivery;
} {
  if (prepared.kind === "direct") {
    return {
      url: prepared.url,
      expiresAt: prepared.expiresAt,
      delivery: prepared.delivery,
    };
  }

  if (prepared.capability.length === 0) {
    throw new FilepackError("DOWNLOAD_UNAVAILABLE");
  }

  return {
    url: `${basePath}/downloads/v1.${encodeURIComponent(prepared.capability)}`,
    expiresAt: prepared.expiresAt,
    delivery: prepared.delivery,
  };
}

/** Creates a download-only Content-Disposition value for an untrusted name. */
export function createAttachmentDisposition(fileName: string): string {
  return createDownloadDisposition(fileName, "attachment");
}

/** Creates a download-only Content-Disposition value for an untrusted name. */
export function createDownloadDisposition(
  fileName: string,
  delivery: DownloadDelivery,
): string {
  if (delivery !== "attachment" && delivery !== "inline") {
    throw new FilepackError("INVALID_REQUEST");
  }
  const encoded = Array.from(
    new TextEncoder().encode(fileName),
    (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
  ).join("");
  return `${delivery}; filename="download"; filename*=UTF-8''${encoded}`;
}
