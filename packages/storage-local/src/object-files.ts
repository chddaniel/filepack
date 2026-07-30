import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";

import type { ObjectKey } from "@filepack/core";

import { activeTransferPaths } from "./coordination.js";
import { isNodeError, storageError } from "./errors.js";

const MAGIC = new TextEncoder().encode("FPLCL001");
const PREFIX_SIZE = MAGIC.byteLength + 4;
const MAX_OBJECT_KEY_BYTES = 4_096;
const MAX_CONTENT_TYPE_BYTES = 1_024;

export interface ObjectHeader {
  readonly version: 1;
  readonly objectKey: ObjectKey;
  readonly contentType: string;
  readonly size: number;
}

export interface OpenedObject {
  readonly handle: FileHandle;
  readonly header: ObjectHeader;
  readonly bodyOffset: number;
}

export async function initializeDirectory(directory: string): Promise<string> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const resolved = await realpath(directory);
    await removeStaleTransfers(resolved);
    return resolved;
  } catch (cause) {
    throw storageError(cause);
  }
}

async function removeStaleTransfers(directory: string): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  await Promise.all(
    entries
      .filter(
        (entry) =>
          (entry.isFile() || entry.isSymbolicLink()) &&
          /^\.filepack-[a-f0-9]{36}\.(?:body|stage)$/u.test(entry.name),
      )
      .map((entry) => join(directory, entry.name))
      .filter((path) => !activeTransferPaths.has(path))
      .map(unlinkStaleTransfer),
  );
}

export function objectPath(directory: string, objectKey: ObjectKey): string {
  const digest = createHash("sha256").update(objectKey).digest("hex");
  return join(directory, `object-${digest}.fpl`);
}

export async function openStoredObject(
  directory: string,
  objectKey: ObjectKey,
): Promise<OpenedObject | null> {
  const path = objectPath(directory, objectKey);
  let before: BigIntStats;
  try {
    before = await lstat(path, { bigint: true });
  } catch (cause) {
    if (isNodeError(cause, "ENOENT")) {
      return null;
    }
    throw storageError(cause);
  }
  if (!before.isFile()) {
    throw storageError(new Error("Local object path is not a regular file."));
  }

  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | noFollowFlag());
  } catch (cause) {
    if (isNodeError(cause, "ENOENT")) {
      return null;
    }
    throw storageError(cause);
  }

  try {
    const opened = await handle.stat({ bigint: true });
    const after = await lstat(path, { bigint: true });
    if (
      !opened.isFile() ||
      !after.isFile() ||
      !sameFile(before, opened) ||
      !sameFile(opened, after)
    ) {
      throw new Error("Local object is not a regular file.");
    }
    const { header, bodyOffset } = await readHeader(handle);
    if (
      header.objectKey !== objectKey ||
      opened.size !== BigInt(bodyOffset + header.size)
    ) {
      throw new Error("Local object metadata is inconsistent.");
    }
    return { handle, header, bodyOffset };
  } catch (cause) {
    await closeQuietly(handle);
    throw storageError(cause);
  }
}

function noFollowFlag(): number {
  return typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

export async function openExclusive(path: string): Promise<FileHandle> {
  return open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | noFollowFlag(),
    0o600,
  );
}

export async function writeStream(
  handle: FileHandle,
  body: ReadableStream<Uint8Array>,
): Promise<number> {
  const reader = body.getReader();
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        return size;
      }
      await writeAll(handle, result.value);
      size += result.value.byteLength;
    }
  } catch (cause) {
    await reader.cancel(cause).catch(() => undefined);
    throw cause;
  } finally {
    reader.releaseLock();
  }
}

export async function writeHeader(
  handle: FileHandle,
  header: ObjectHeader,
): Promise<void> {
  const encoded = new TextEncoder().encode(JSON.stringify(header));
  const prefix = new Uint8Array(PREFIX_SIZE);
  prefix.set(MAGIC);
  new DataView(prefix.buffer).setUint32(MAGIC.byteLength, encoded.byteLength);
  await writeAll(handle, prefix);
  await writeAll(handle, encoded);
}

export async function appendFile(
  destination: FileHandle,
  sourcePath: string,
): Promise<void> {
  const source = await open(sourcePath, constants.O_RDONLY | noFollowFlag());
  try {
    const buffer = new Uint8Array(64 * 1_024);
    let position = 0;
    while (true) {
      const { bytesRead } = await source.read(
        buffer,
        0,
        buffer.byteLength,
        position,
      );
      if (bytesRead === 0) {
        return;
      }
      await writeAll(destination, buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    await source.close();
  }
}

export async function writeAll(
  handle: FileHandle,
  bytes: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(
      bytes,
      offset,
      bytes.byteLength - offset,
      null,
    );
    if (bytesWritten === 0) {
      throw new Error("Local object write made no progress.");
    }
    offset += bytesWritten;
  }
}

async function readHeader(
  handle: FileHandle,
): Promise<{ readonly header: ObjectHeader; readonly bodyOffset: number }> {
  const prefix = new Uint8Array(PREFIX_SIZE);
  await readExactly(handle, prefix, 0);
  if (
    !prefix
      .subarray(0, MAGIC.byteLength)
      .every((byte, index) => byte === MAGIC[index])
  ) {
    throw new Error("Local object format is invalid.");
  }
  const headerSize = new DataView(prefix.buffer).getUint32(MAGIC.byteLength);
  if (
    headerSize === 0 ||
    headerSize > MAX_OBJECT_KEY_BYTES + MAX_CONTENT_TYPE_BYTES + 256
  ) {
    throw new Error("Local object header size is invalid.");
  }
  const encoded = new Uint8Array(headerSize);
  await readExactly(handle, encoded, PREFIX_SIZE);
  const parsed: unknown = JSON.parse(new TextDecoder().decode(encoded));
  if (!isObjectHeader(parsed)) {
    throw new Error("Local object header is invalid.");
  }
  return { header: parsed, bodyOffset: PREFIX_SIZE + headerSize };
}

async function readExactly(
  handle: FileHandle,
  bytes: Uint8Array,
  position: number,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesRead } = await handle.read(
      bytes,
      offset,
      bytes.byteLength - offset,
      position + offset,
    );
    if (bytesRead === 0) {
      throw new Error("Local object is truncated.");
    }
    offset += bytesRead;
  }
}

function isObjectHeader(value: unknown): value is ObjectHeader {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<ObjectHeader>;
  return (
    candidate.version === 1 &&
    typeof candidate.objectKey === "string" &&
    typeof candidate.contentType === "string" &&
    typeof candidate.size === "number" &&
    Number.isSafeInteger(candidate.size) &&
    candidate.size >= 0
  );
}

export function fileBodyStream(
  handle: FileHandle,
  bodyOffset: number,
  size: number,
): ReadableStream<Uint8Array> {
  let position = 0;
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await closeQuietly(handle);
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (position === size) {
        await close();
        controller.close();
        return;
      }
      const chunk = new Uint8Array(Math.min(64 * 1_024, size - position));
      try {
        const { bytesRead } = await handle.read(
          chunk,
          0,
          chunk.byteLength,
          bodyOffset + position,
        );
        if (bytesRead === 0) {
          throw new Error("Local object body is truncated.");
        }
        position += bytesRead;
        controller.enqueue(chunk.subarray(0, bytesRead));
      } catch (cause) {
        await close();
        controller.error(storageError(cause));
      }
    },
    async cancel() {
      await close();
    },
  });
}

export async function closeQuietly(
  handle: FileHandle | undefined,
): Promise<void> {
  if (handle !== undefined) {
    await handle.close().catch(() => undefined);
  }
}

export async function unlinkQuietly(path: string): Promise<void> {
  await unlink(path).catch(() => undefined);
}

export async function unlinkIfExists(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (cause) {
    if (!isNodeError(cause, "ENOENT")) {
      throw cause;
    }
  }
}

async function unlinkStaleTransfer(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (cause) {
    if (!isNodeError(cause, "ENOENT")) {
      throw cause;
    }
  }
}
