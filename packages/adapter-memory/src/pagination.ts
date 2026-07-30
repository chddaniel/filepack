import {
  FilepackError,
  type FileId,
  type IsoTimestamp,
  type ReadyFilePage,
  type ReadyFileRecord,
} from "@filepack/core";

import { clone, validateLimit } from "./lifecycle.js";

interface ReadyCursor {
  readonly readyAt: IsoTimestamp;
  readonly id: FileId;
}

export function pageReadyFiles(
  files: readonly ReadyFileRecord[],
  encodedCursor: string | undefined,
  limit: number,
): ReadyFilePage {
  validateLimit(limit);
  const cursor =
    encodedCursor === undefined ? undefined : decodeCursor(encodedCursor);
  const ordered = [...files]
    .sort(compareReadyFiles)
    .filter((file) => cursor === undefined || isAfterCursor(file, cursor));
  const page = ordered.slice(0, limit).map((file) => clone(file));
  const last = page.at(-1);
  return {
    files: page,
    ...(ordered.length > page.length && last !== undefined
      ? { nextCursor: encodeCursor(last) }
      : {}),
  };
}

function compareReadyFiles(
  left: ReadyFileRecord,
  right: ReadyFileRecord,
): number {
  return (
    left.readyAt.localeCompare(right.readyAt) || left.id.localeCompare(right.id)
  );
}

function isAfterCursor(file: ReadyFileRecord, cursor: ReadyCursor): boolean {
  return (
    file.readyAt > cursor.readyAt ||
    (file.readyAt === cursor.readyAt && file.id > cursor.id)
  );
}

function encodeCursor(file: ReadyFileRecord): string {
  return encodeURIComponent(`${file.readyAt}\n${file.id}`);
}

function decodeCursor(cursor: string): ReadyCursor {
  let decoded: string;
  try {
    decoded = decodeURIComponent(cursor);
  } catch (cause) {
    throw new FilepackError("INVALID_REQUEST", { cause });
  }
  const separator = decoded.indexOf("\n");
  const readyAt = decoded.slice(0, separator);
  if (
    separator <= 0 ||
    separator === decoded.length - 1 ||
    decoded.indexOf("\n", separator + 1) !== -1 ||
    !Number.isFinite(Date.parse(readyAt)) ||
    new Date(readyAt).toISOString() !== readyAt
  ) {
    throw new FilepackError("INVALID_REQUEST");
  }
  return {
    readyAt,
    id: decoded.slice(separator + 1),
  };
}
