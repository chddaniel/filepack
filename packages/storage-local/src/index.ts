/**
 * `@filepack/storage-local` — development-only local disk ObjectStorage.
 *
 * Stored objects survive process restarts. Temporary upload and download
 * capabilities do not, so this adapter is intended for one development
 * process only.
 *
 * @module
 */

import { constants, type BigIntStats } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { isAbsolute, join } from "node:path";

import {
  FilepackError,
  isFilepackError,
  type DownloadBody,
  type IsoTimestamp,
  type ObjectKey,
  type ObjectStorage,
  type PreparedDownload,
  type PreparedUpload,
} from "@filepack/core";

const MAGIC = new TextEncoder().encode("FPLCL001");
const PREFIX_SIZE = MAGIC.byteLength + 4;
const MAX_OBJECT_KEY_BYTES = 4_096;
const MAX_CONTENT_TYPE_BYTES = 1_024;
const SEALED_CONTENT_TYPE = "application/x-filepack-sealed";
const activeTransferPaths = new Set<string>();
const objectCoordinators = new Map<string, ObjectCoordinator>();

/** Configuration for {@link localAdapter}. */
export interface LocalAdapterOptions {
  /** Absolute directory that owns Filepack's development object files. */
  readonly directory: string;
}

interface UploadCapability {
  readonly objectKey: ObjectKey;
  readonly contentType: string;
  readonly expiresAt: number;
}

interface DownloadCapability {
  readonly objectKey: ObjectKey;
  readonly expiresAt: number;
}

interface ObjectHeader {
  readonly version: 1;
  readonly objectKey: ObjectKey;
  readonly contentType: string;
  readonly size: number;
}

interface OpenedObject {
  readonly handle: FileHandle;
  readonly header: ObjectHeader;
  readonly bodyOffset: number;
}

interface ObjectCoordinator {
  generation: number;
  reservations: number;
  pending: number;
  tail: Promise<void>;
}

interface PublicationReservation {
  readonly key: string;
  readonly coordinator: ObjectCoordinator;
  readonly generation: number;
}

class LocalStorage implements ObjectStorage {
  private directory: Promise<string> | undefined;
  private readonly uploads = new Map<string, UploadCapability>();
  private readonly downloads = new Map<string, DownloadCapability>();

  constructor(private readonly directoryPath: string) {}

  async prepareUpload(input: {
    readonly objectKey: ObjectKey;
    readonly contentType: string;
    readonly expiresAt: IsoTimestamp;
  }): Promise<PreparedUpload> {
    validateObjectInput(input.objectKey, input.contentType);
    const expiresAt = parseExpiry(input.expiresAt);
    await this.getDirectory();
    this.pruneExpiredCapabilities();
    const capability = createCapability(this.uploads, this.downloads);
    this.uploads.set(capability, {
      objectKey: input.objectKey,
      contentType: input.contentType,
      expiresAt,
    });
    return { kind: "handler", capability, expiresAt: input.expiresAt };
  }

  async writeObject(input: {
    readonly capability: string;
    readonly contentType: string;
    readonly body: ReadableStream<Uint8Array>;
  }): Promise<void> {
    this.pruneExpiredCapabilities();
    const prepared = this.uploads.get(input.capability);
    if (prepared === undefined || prepared.contentType !== input.contentType) {
      throw new FilepackError("UPLOAD_CONFLICT");
    }

    const directory = await this.getDirectory();
    const suffix = randomBytes(18).toString("hex");
    const bodyPath = join(directory, `.filepack-${suffix}.body`);
    const stagedPath = join(directory, `.filepack-${suffix}.stage`);
    const finalPath = objectPath(directory, prepared.objectKey);
    let bodyHandle: FileHandle | undefined;
    let stagedHandle: FileHandle | undefined;
    let publication: PublicationReservation | undefined;

    try {
      activeTransferPaths.add(bodyPath);
      activeTransferPaths.add(stagedPath);
      publication = await reservePublication(finalPath);
      bodyHandle = await openExclusive(bodyPath);
      const size = await writeStream(bodyHandle, input.body);
      await bodyHandle.sync();
      await bodyHandle.close();
      bodyHandle = undefined;

      const header: ObjectHeader = {
        version: 1,
        objectKey: prepared.objectKey,
        contentType: prepared.contentType,
        size,
      };
      stagedHandle = await openExclusive(stagedPath);
      await writeHeader(stagedHandle, header);
      await appendFile(stagedHandle, bodyPath);
      await stagedHandle.sync();
      await stagedHandle.close();
      stagedHandle = undefined;

      await publishObject(publication, async () => {
        if (prepared.expiresAt <= Date.now()) {
          this.uploads.delete(input.capability);
          throw new FilepackError("UPLOAD_CONFLICT");
        }
        await link(stagedPath, finalPath);
        this.uploads.delete(input.capability);
      });
    } catch (cause) {
      if (isNodeError(cause, "EEXIST")) {
        throw new FilepackError("UPLOAD_CONFLICT", { cause });
      }
      throw storageError(cause);
    } finally {
      await closeQuietly(bodyHandle);
      await closeQuietly(stagedHandle);
      await Promise.all([unlinkQuietly(bodyPath), unlinkQuietly(stagedPath)]);
      activeTransferPaths.delete(bodyPath);
      activeTransferPaths.delete(stagedPath);
      if (publication !== undefined) {
        await releasePublication(publication);
      }
    }
  }

  async inspectObject(input: {
    readonly objectKey: ObjectKey;
  }): Promise<{ readonly size: number; readonly contentType: string } | null> {
    validateObjectKey(input.objectKey);
    const opened = await this.openObject(input.objectKey);
    if (opened === null) {
      return null;
    }
    try {
      return {
        size: opened.header.size,
        contentType: opened.header.contentType,
      };
    } finally {
      await opened.handle.close();
    }
  }

  async prepareDownload(input: {
    readonly objectKey: ObjectKey;
    readonly contentDisposition: string;
    readonly expiresAt: IsoTimestamp;
  }): Promise<PreparedDownload> {
    validateObjectKey(input.objectKey);
    validateAttachmentDisposition(input.contentDisposition);
    const expiresAt = parseExpiry(input.expiresAt);
    await this.getDirectory();
    this.pruneExpiredCapabilities();
    const capability = createCapability(this.uploads, this.downloads);
    this.downloads.set(capability, {
      objectKey: input.objectKey,
      expiresAt,
    });
    return { kind: "handler", capability, expiresAt: input.expiresAt };
  }

  async openDownload(input: {
    readonly capability: string;
  }): Promise<DownloadBody | null> {
    this.pruneExpiredCapabilities();
    const prepared = this.downloads.get(input.capability);
    if (prepared === undefined) {
      return null;
    }
    const opened = await this.openObject(prepared.objectKey);
    if (opened === null) {
      return null;
    }
    return {
      body: fileBodyStream(
        opened.handle,
        opened.bodyOffset,
        opened.header.size,
      ),
      size: opened.header.size,
      contentType: opened.header.contentType,
    };
  }

  async deleteObject(input: { readonly objectKey: ObjectKey }): Promise<void> {
    validateObjectKey(input.objectKey);
    const directory = await this.getDirectory();
    const finalPath = objectPath(directory, input.objectKey);
    await withObjectCoordinator(finalPath, async (coordinator) => {
      try {
        await unlink(finalPath);
      } catch (cause) {
        if (!isNodeError(cause, "ENOENT")) {
          throw storageError(cause);
        }
      }
      coordinator.generation += 1;
    });
  }

  async sealObject(input: { readonly objectKey: ObjectKey }): Promise<void> {
    validateObjectKey(input.objectKey);
    const directory = await this.getDirectory();
    const suffix = randomBytes(18).toString("hex");
    const stagedPath = join(directory, `.filepack-${suffix}.stage`);
    const finalPath = objectPath(directory, input.objectKey);
    activeTransferPaths.add(stagedPath);
    try {
      await withObjectCoordinator(finalPath, async (coordinator) => {
        let stagedHandle: FileHandle | undefined;
        try {
          stagedHandle = await openExclusive(stagedPath);
          await writeHeader(stagedHandle, {
            version: 1,
            objectKey: input.objectKey,
            contentType: SEALED_CONTENT_TYPE,
            size: 0,
          });
          await stagedHandle.sync();
          await stagedHandle.close();
          stagedHandle = undefined;
          await rename(stagedPath, finalPath);
          coordinator.generation += 1;
        } catch (cause) {
          throw storageError(cause);
        } finally {
          await closeQuietly(stagedHandle);
          await unlinkQuietly(stagedPath);
        }
      });
    } finally {
      activeTransferPaths.delete(stagedPath);
    }
  }

  private async openObject(objectKey: ObjectKey): Promise<OpenedObject | null> {
    const directory = await this.getDirectory();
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

  private getDirectory(): Promise<string> {
    this.directory ??= initializeDirectory(this.directoryPath);
    return this.directory;
  }

  private pruneExpiredCapabilities(now = Date.now()): void {
    for (const [capability, prepared] of this.uploads) {
      if (prepared.expiresAt <= now) {
        this.uploads.delete(capability);
      }
    }
    for (const [capability, prepared] of this.downloads) {
      if (prepared.expiresAt <= now) {
        this.downloads.delete(capability);
      }
    }
  }
}

/**
 * Creates development-only local disk object storage.
 *
 * The directory must be absolute. Object bytes and MIME metadata persist, but
 * temporary capabilities remain process-local and expire in memory.
 */
export function localAdapter(options: LocalAdapterOptions): ObjectStorage {
  if (!isAbsolute(options.directory)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  return new LocalStorage(options.directory);
}

async function initializeDirectory(directory: string): Promise<string> {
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

function objectPath(directory: string, objectKey: ObjectKey): string {
  const digest = createHash("sha256").update(objectKey).digest("hex");
  return join(directory, `object-${digest}.fpl`);
}

function noFollowFlag(): number {
  return typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function createCapability(
  uploads: ReadonlyMap<string, UploadCapability>,
  downloads: ReadonlyMap<string, DownloadCapability>,
): string {
  while (true) {
    const capability = randomBytes(32).toString("base64url");
    if (!uploads.has(capability) && !downloads.has(capability)) {
      return capability;
    }
  }
}

function validateObjectInput(objectKey: ObjectKey, contentType: string): void {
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

function validateObjectKey(objectKey: ObjectKey): void {
  const objectKeySize = new TextEncoder().encode(objectKey).byteLength;
  if (
    objectKey.length === 0 ||
    objectKeySize > MAX_OBJECT_KEY_BYTES ||
    objectKey.includes("\0")
  ) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}

function validateAttachmentDisposition(value: string): void {
  if (!/^attachment(?:;|$)/iu.test(value) || /[\r\n\0]/u.test(value)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}

function parseExpiry(value: IsoTimestamp): number {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  return milliseconds;
}

async function reservePublication(
  key: string,
): Promise<PublicationReservation> {
  return withObjectCoordinator(key, (coordinator) => {
    coordinator.reservations += 1;
    return {
      key,
      coordinator,
      generation: coordinator.generation,
    };
  });
}

async function publishObject(
  reservation: PublicationReservation,
  publish: () => Promise<void>,
): Promise<void> {
  await withObjectCoordinator(reservation.key, async (coordinator) => {
    if (
      coordinator !== reservation.coordinator ||
      coordinator.generation !== reservation.generation
    ) {
      throw new FilepackError("UPLOAD_CONFLICT");
    }
    await publish();
    coordinator.generation += 1;
  });
}

async function releasePublication(
  reservation: PublicationReservation,
): Promise<void> {
  await withObjectCoordinator(reservation.key, (coordinator) => {
    if (coordinator === reservation.coordinator) {
      coordinator.reservations -= 1;
    }
  });
}

async function withObjectCoordinator<T>(
  key: string,
  operation: (coordinator: ObjectCoordinator) => T | Promise<T>,
): Promise<T> {
  let coordinator = objectCoordinators.get(key);
  if (coordinator === undefined) {
    coordinator = {
      generation: 0,
      reservations: 0,
      pending: 0,
      tail: Promise.resolve(),
    };
    objectCoordinators.set(key, coordinator);
  }

  coordinator.pending += 1;
  const previous = coordinator.tail;
  let release: (() => void) | undefined;
  coordinator.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation(coordinator);
  } finally {
    coordinator.pending -= 1;
    release?.();
    if (
      coordinator.pending === 0 &&
      coordinator.reservations === 0 &&
      objectCoordinators.get(key) === coordinator
    ) {
      objectCoordinators.delete(key);
    }
  }
}

async function openExclusive(path: string): Promise<FileHandle> {
  return open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | noFollowFlag(),
    0o600,
  );
}

async function writeStream(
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

async function writeHeader(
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

async function appendFile(destination: FileHandle, sourcePath: string) {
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

async function writeAll(handle: FileHandle, bytes: Uint8Array): Promise<void> {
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

function fileBodyStream(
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

async function closeQuietly(handle: FileHandle | undefined): Promise<void> {
  if (handle !== undefined) {
    await handle.close().catch(() => undefined);
  }
}

async function unlinkQuietly(path: string): Promise<void> {
  await unlink(path).catch(() => undefined);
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

function isNodeError(cause: unknown, code: string): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === code
  );
}

function storageError(cause: unknown): FilepackError {
  return isFilepackError(cause)
    ? cause
    : new FilepackError("STORAGE_UNAVAILABLE", { cause });
}
