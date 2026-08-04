import {
  FilepackError,
  type MultipartPartInput,
  type ObjectKey,
} from "@filepack/core";

export function validateBucket(bucket: string): void {
  if (bucket.trim().length === 0 || /[\r\n\0]/u.test(bucket)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}

export function validateObjectInput(
  objectKey: ObjectKey,
  contentType: string,
): void {
  validateObjectKey(objectKey);
  if (contentType.length === 0 || /[\r\n\0]/u.test(contentType)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}

export function validateObjectKey(objectKey: ObjectKey): void {
  if (objectKey.length === 0 || objectKey.includes("\0")) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}

export function validateSessionId(sessionId: string): void {
  if (
    sessionId.length === 0 ||
    sessionId.length > 4_096 ||
    /[\r\n\0]/u.test(sessionId)
  ) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}

export function validateMultipartPartInput(part: MultipartPartInput): void {
  if (
    !Number.isSafeInteger(part.partNumber) ||
    part.partNumber < 1 ||
    part.partNumber > 10_000 ||
    !Number.isSafeInteger(part.expectedSize) ||
    part.expectedSize < 0 ||
    part.expectedSize > 5 * 1024 * 1024 * 1024
  ) {
    throw new FilepackError("UPLOAD_PART_INVALID");
  }
}

export function validateCompletedParts(
  parts: readonly { readonly partNumber: number; readonly etag: string }[],
): void {
  if (
    parts.length === 0 ||
    parts.length > 10_000 ||
    parts.some(
      (part, index) =>
        part.partNumber !== index + 1 ||
        part.etag.length === 0 ||
        part.etag.length > 1_024 ||
        /[\r\n]/u.test(part.etag),
    )
  ) {
    throw new FilepackError("UPLOAD_PART_INVALID");
  }
}

export function validateDownloadDisposition(value: string): void {
  if (
    !/^(?:attachment|inline)(?:;|$)/iu.test(value) ||
    /[\r\n\0]/u.test(value)
  ) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}
