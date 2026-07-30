import { FilepackError, isFilepackError } from "@filepack/core";

interface S3ErrorShape {
  readonly name?: unknown;
  readonly Code?: unknown;
  readonly $metadata?: { readonly httpStatusCode?: unknown };
}

function s3Error(cause: unknown): S3ErrorShape | null {
  if (typeof cause !== "object" || cause === null) {
    return null;
  }
  return cause as S3ErrorShape;
}

export function isExplicitNoSuchKey(cause: unknown): boolean {
  const error = s3Error(cause);
  return error?.name === "NoSuchKey" || error?.Code === "NoSuchKey";
}

export function isHeadObjectNotFound(cause: unknown): boolean {
  const error = s3Error(cause);
  return error?.name === "NotFound" && error.$metadata?.httpStatusCode === 404;
}

export function isNoSuchUpload(cause: unknown): boolean {
  const error = s3Error(cause);
  return error?.name === "NoSuchUpload" || error?.Code === "NoSuchUpload";
}

export function isConditionalRequestConflict(cause: unknown): boolean {
  const error = s3Error(cause);
  return (
    error?.name === "ConditionalRequestConflict" ||
    error?.Code === "ConditionalRequestConflict"
  );
}

export function isPreconditionFailed(cause: unknown): boolean {
  const error = s3Error(cause);
  return (
    error?.$metadata?.httpStatusCode === 412 ||
    error?.name === "PreconditionFailed" ||
    error?.Code === "PreconditionFailed"
  );
}

export function storageError(cause: unknown): FilepackError {
  return isFilepackError(cause)
    ? cause
    : new FilepackError("STORAGE_UNAVAILABLE", { cause });
}
