import { FilepackError, isFilepackError } from "@filepack/core";

export function isNodeError(cause: unknown, code: string): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === code
  );
}

export function storageError(cause: unknown): FilepackError {
  return isFilepackError(cause)
    ? cause
    : new FilepackError("STORAGE_UNAVAILABLE", { cause });
}
