import {
  FilepackError,
  type IsoTimestamp,
  type MultipartPartInput,
  type ObjectKey,
} from "@filepack/core";

const MAX_OBJECT_KEY_BYTES = 4_096;
const MAX_CONTENT_TYPE_BYTES = 1_024;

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

export function validateObjectInput(
  objectKey: ObjectKey,
  contentType: string,
): void {
  validateObjectKey(objectKey);
  const contentTypeSize = new TextEncoder().encode(contentType).byteLength;
  if (
    contentType.length === 0 ||
    contentTypeSize > MAX_CONTENT_TYPE_BYTES ||
    /[\r\n\0]/u.test(contentType)
  ) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}

export function validateObjectKey(objectKey: ObjectKey): void {
  const objectKeySize = new TextEncoder().encode(objectKey).byteLength;
  if (
    objectKey.length === 0 ||
    objectKeySize > MAX_OBJECT_KEY_BYTES ||
    objectKey.includes("\0")
  ) {
    throw new FilepackError("INVALID_CONFIGURATION");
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

export function parseExpiry(value: IsoTimestamp): number {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  return milliseconds;
}
