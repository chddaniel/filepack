import type { FileId, ObjectKey, UploadAttemptId } from "./domain.js";
import { FilepackError } from "./errors.js";

const RANDOM_BYTE_COUNT = 24;

/** Generates a cryptographically random opaque identifier. */
export function generateOpaqueId(): string {
  if (typeof globalThis.crypto?.getRandomValues !== "function") {
    throw new FilepackError("INTERNAL_ERROR");
  }

  const bytes = new Uint8Array(RANDOM_BYTE_COUNT);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/** Generates an opaque file record identifier. */
export function generateFileId(): FileId {
  return generateOpaqueId();
}

/** Generates an opaque upload attempt identifier. */
export function generateUploadAttemptId(): UploadAttemptId {
  return generateOpaqueId();
}

/** Generates a server-owned object key. */
export function generateObjectKey(): ObjectKey {
  return `objects/${generateOpaqueId()}`;
}
