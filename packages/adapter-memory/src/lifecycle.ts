import {
  FilepackError,
  type ActiveUploadAttempt,
  type IsoTimestamp,
  type MultipartActiveUploadAttempt,
  type MultipartPartReceipt,
  type ObjectCleanupTarget,
  type ObjectKey,
  type TerminalAttemptStatus,
} from "@filepack/core";

export function validateLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("Record-store limit must be a positive safe integer.");
  }
}

export function objectMatchesAttempt(
  attempt: ActiveUploadAttempt,
  object: {
    readonly objectKey: ObjectKey;
    readonly contentType: string;
    readonly size: number;
  },
): boolean {
  return (
    attempt.objectKey === object.objectKey &&
    attempt.expectedContentType === object.contentType &&
    attempt.expectedSize === object.size
  );
}

export function cleanupTarget(
  attempt: ActiveUploadAttempt,
  status: TerminalAttemptStatus,
): ObjectCleanupTarget {
  return {
    objectKey: attempt.objectKey,
    reason:
      status === "aborted"
        ? "upload_aborted"
        : status === "expired"
          ? "upload_expired"
          : "upload_failed",
    deleteAfter: attempt.deleteAfter,
    ...(attempt.transferKind === "multipart" &&
    attempt.multipartSessionId !== undefined
      ? { multipartSessionId: attempt.multipartSessionId }
      : {}),
  };
}

export function validatePartReceipt(
  attempt: MultipartActiveUploadAttempt,
  part: MultipartPartReceipt,
): void {
  if (
    !Number.isSafeInteger(part.partNumber) ||
    part.partNumber < 1 ||
    part.partNumber > attempt.partCount ||
    typeof part.etag !== "string" ||
    part.etag.length === 0 ||
    part.etag.length > 1_024
  ) {
    throw new FilepackError("UPLOAD_PART_INVALID");
  }
}

export function deletedCleanup(
  objectKey: ObjectKey,
  deleteAfter: IsoTimestamp,
  multipartSessionId?: string,
): ObjectCleanupTarget {
  return {
    objectKey,
    reason: "file_deleted",
    deleteAfter,
    ...(multipartSessionId === undefined ? {} : { multipartSessionId }),
  };
}

export function validateLease(
  now: IsoTimestamp,
  leaseExpiresAt: IsoTimestamp,
): void {
  if (compareTime(leaseExpiresAt, now) <= 0) {
    throw new Error("Cleanup lease must expire after claim time.");
  }
}

export function compareTime(left: IsoTimestamp, right: IsoTimestamp): number {
  return Date.parse(left) - Date.parse(right);
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}
