import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  open,
  readFile,
  readdir,
  rename,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";

import { FilepackError, type ObjectKey } from "@filepack/core";

import { isNodeError, storageError } from "./errors.js";
import {
  closeQuietly,
  openExclusive,
  unlinkIfExists,
  writeAll,
} from "./object-files.js";

export interface LocalMultipartSession {
  readonly version: 1;
  readonly sessionId: string;
  readonly objectKey: ObjectKey;
  readonly contentType: string;
  readonly completion?: LocalMultipartCompletion;
}

export interface LocalMultipartCompletion {
  readonly size: number;
  readonly etag: string;
}

function multipartSessionDigest(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

export function multipartSessionPath(
  directory: string,
  sessionId: string,
): string {
  return join(directory, `multipart-${multipartSessionDigest(sessionId)}.json`);
}

export function multipartPartPath(
  directory: string,
  sessionId: string,
  partNumber: number,
): string {
  return join(
    directory,
    `multipart-${multipartSessionDigest(sessionId)}-part-${partNumber}.bin`,
  );
}

export async function readMultipartSession(
  directory: string,
  sessionId: string,
): Promise<LocalMultipartSession | null> {
  if (sessionId.length === 0) {
    throw new FilepackError("UPLOAD_CONFLICT");
  }
  let encoded: Uint8Array;
  try {
    encoded = await readFile(multipartSessionPath(directory, sessionId));
  } catch (cause) {
    if (isNodeError(cause, "ENOENT")) {
      return null;
    }
    throw storageError(cause);
  }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(encoded));
    if (!isLocalMultipartSession(parsed) || parsed.sessionId !== sessionId) {
      throw new Error("Local multipart session is invalid.");
    }
    return parsed;
  } catch (cause) {
    throw storageError(cause);
  }
}

function isLocalMultipartSession(
  value: unknown,
): value is LocalMultipartSession {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<LocalMultipartSession>;
  return (
    candidate.version === 1 &&
    typeof candidate.sessionId === "string" &&
    typeof candidate.objectKey === "string" &&
    typeof candidate.contentType === "string" &&
    (candidate.completion === undefined ||
      (typeof candidate.completion === "object" &&
        candidate.completion !== null &&
        Number.isSafeInteger(candidate.completion.size) &&
        candidate.completion.size >= 0 &&
        typeof candidate.completion.etag === "string" &&
        /^"[a-f0-9]{64}"$/u.test(candidate.completion.etag)))
  );
}

export async function persistMultipartCompletion(
  sessionPath: string,
  stagedPath: string,
  session: LocalMultipartSession,
  completion: LocalMultipartCompletion,
): Promise<LocalMultipartSession> {
  const completed = { ...session, completion };
  let handle: FileHandle | undefined;
  try {
    handle = await openExclusive(stagedPath);
    await writeAll(handle, new TextEncoder().encode(JSON.stringify(completed)));
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(stagedPath, sessionPath);
    return completed;
  } finally {
    await closeQuietly(handle);
  }
}

export async function removeMultipartSession(
  directory: string,
  sessionId: string,
): Promise<void> {
  const digest = multipartSessionDigest(sessionId);
  const entries = await readdir(directory, { withFileTypes: true });
  const sessionName = `multipart-${digest}.json`;
  const partPrefix = `multipart-${digest}-part-`;
  const partNames = entries
    .map((entry) => entry.name)
    .filter((name) => name.startsWith(partPrefix))
    .sort();
  for (const name of partNames) {
    await unlinkIfExists(join(directory, name));
  }
  await unlinkIfExists(join(directory, sessionName));
}

export async function hashFile(
  path: string,
): Promise<{ readonly etag: string; readonly size: number }> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | noFollowFlag());
    const stats = await handle.stat();
    if (!stats.isFile() || !Number.isSafeInteger(stats.size)) {
      throw new Error("Local multipart part is invalid.");
    }
    const hash = createHash("sha256");
    const buffer = new Uint8Array(64 * 1024);
    let position = 0;
    while (position < stats.size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.byteLength, stats.size - position),
        position,
      );
      if (bytesRead === 0) {
        throw new Error("Local multipart part is truncated.");
      }
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return { etag: `"${hash.digest("hex")}"`, size: stats.size };
  } catch (cause) {
    throw storageError(cause);
  } finally {
    await closeQuietly(handle);
  }
}

export async function hashFileRegion(
  handle: FileHandle,
  offset: number,
  size: number,
): Promise<string> {
  const hash = createHash("sha256");
  const buffer = new Uint8Array(64 * 1024);
  let position = 0;
  while (position < size) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.byteLength, size - position),
      offset + position,
    );
    if (bytesRead === 0) {
      throw new Error("Local multipart object is truncated.");
    }
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return `"${hash.digest("hex")}"`;
}

export async function writeMultipartStream(
  handle: FileHandle,
  body: ReadableStream<Uint8Array>,
  expectedSize: number,
): Promise<string> {
  const reader = body.getReader();
  const hash = createHash("sha256");
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        if (size !== expectedSize) {
          throw new FilepackError("UPLOAD_PART_INVALID");
        }
        return `"${hash.digest("hex")}"`;
      }
      size += result.value.byteLength;
      if (size > expectedSize) {
        throw new FilepackError("UPLOAD_PART_INVALID");
      }
      await writeAll(handle, result.value);
      hash.update(result.value);
    }
  } catch (cause) {
    await reader.cancel(cause).catch(() => undefined);
    throw cause;
  } finally {
    reader.releaseLock();
  }
}

function noFollowFlag(): number {
  return typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
}
