/**
 * Internal development-only local disk ObjectStorage implementation.
 *
 * Stored objects survive process restarts. Temporary upload and download
 * capabilities do not, so this adapter is intended for one development
 * process only.
 *
 * @module
 */

import { link, rename, unlink, type FileHandle } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { isAbsolute, join } from "node:path";

import {
  FilepackError,
  type DownloadBody,
  type DownloadRange,
  type DownloadDelivery,
  type IsoTimestamp,
  type MultipartObjectStorage,
  type MultipartPartInput,
  type ObjectKey,
  type ObjectStorage,
  type PreparedDownload,
  type PreparedUpload,
} from "@filepack/core";

import { createCapability } from "./capabilities.js";
import {
  activeTransferPaths,
  publishObject,
  releasePublication,
  reservePublication,
  withObjectCoordinator,
  type PublicationReservation,
} from "./coordination.js";
import { isNodeError, storageError } from "./errors.js";
import {
  hashFile,
  hashFileRegion,
  multipartPartPath,
  multipartSessionPath,
  persistMultipartCompletion,
  readMultipartSession,
  removeMultipartSession,
  writeMultipartStream,
  type LocalMultipartSession,
} from "./multipart-files.js";
import {
  appendFile,
  closeQuietly,
  fileBodyStream,
  initializeDirectory,
  objectPath,
  openExclusive,
  openStoredObject,
  unlinkQuietly,
  writeAll,
  writeHeader,
  writeStream,
  type ObjectHeader,
  type OpenedObject,
} from "./object-files.js";
import {
  parseExpiry,
  validateDownloadDisposition,
  validateMultipartPartInput,
  validateObjectInput,
  validateObjectKey,
} from "./validation.js";

const SEALED_CONTENT_TYPE = "application/x-filepack-sealed";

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
  readonly delivery: DownloadDelivery;
  readonly expiresAt: number;
}

interface MultipartUploadCapability {
  readonly objectKey: ObjectKey;
  readonly sessionId: string;
  readonly partNumber: number;
  readonly expectedSize: number;
  readonly expiresAt: number;
}

class LocalStorage implements ObjectStorage {
  readonly multipart: MultipartObjectStorage = this;
  private directory: Promise<string> | undefined;
  private readonly uploads = new Map<string, UploadCapability>();
  private readonly downloads = new Map<string, DownloadCapability>();
  private readonly multipartUploads = new Map<
    string,
    MultipartUploadCapability
  >();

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
    const capability = createCapability(
      this.uploads,
      this.downloads,
      this.multipartUploads,
    );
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
    readonly delivery?: DownloadDelivery;
    readonly expiresAt: IsoTimestamp;
  }): Promise<PreparedDownload> {
    validateObjectKey(input.objectKey);
    validateDownloadDisposition(input.contentDisposition);
    const expiresAt = parseExpiry(input.expiresAt);
    await this.getDirectory();
    this.pruneExpiredCapabilities();
    const capability = createCapability(
      this.uploads,
      this.downloads,
      this.multipartUploads,
    );
    this.downloads.set(capability, {
      objectKey: input.objectKey,
      delivery: input.delivery ?? "attachment",
      expiresAt,
    });
    return {
      kind: "handler",
      capability,
      delivery: input.delivery ?? "attachment",
      expiresAt: input.expiresAt,
    };
  }

  async openDownload(input: {
    readonly capability: string;
    readonly range?: DownloadRange;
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
    let selected: SelectedRange;
    try {
      selected = selectRange(opened.header.size, input.range);
    } catch (cause) {
      await closeQuietly(opened.handle);
      throw cause;
    }
    return {
      body: fileBodyStream(
        opened.handle,
        opened.bodyOffset + selected.start,
        selected.size,
      ),
      size: selected.size,
      contentType: opened.header.contentType,
      delivery: prepared.delivery,
      contentRange: selected.contentRange,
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

  async createMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly contentType: string;
  }): Promise<{ readonly sessionId: string }> {
    validateObjectInput(input.objectKey, input.contentType);
    const directory = await this.getDirectory();
    const sessionId = randomBytes(32).toString("base64url");
    const path = multipartSessionPath(directory, sessionId);
    let handle: FileHandle | undefined;
    try {
      handle = await openExclusive(path);
      await writeAll(
        handle,
        new TextEncoder().encode(
          JSON.stringify({
            version: 1,
            sessionId,
            objectKey: input.objectKey,
            contentType: input.contentType,
          } satisfies LocalMultipartSession),
        ),
      );
      await handle.sync();
      return { sessionId };
    } catch (cause) {
      throw storageError(cause);
    } finally {
      await closeQuietly(handle);
    }
  }

  async prepareMultipartParts(input: {
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
    readonly parts: readonly MultipartPartInput[];
    readonly expiresAt: IsoTimestamp;
  }): Promise<
    readonly {
      readonly partNumber: number;
      readonly kind: "handler";
      readonly capability: string;
      readonly expiresAt: IsoTimestamp;
    }[]
  > {
    validateObjectKey(input.objectKey);
    const expiresAt = parseExpiry(input.expiresAt);
    const directory = await this.getDirectory();
    const session = await readMultipartSession(directory, input.sessionId);
    if (session === null || session.objectKey !== input.objectKey) {
      throw new FilepackError("UPLOAD_CONFLICT");
    }
    this.pruneExpiredCapabilities();
    return input.parts.map((part) => {
      validateMultipartPartInput(part);
      const capability = createCapability(
        this.uploads,
        this.downloads,
        this.multipartUploads,
      );
      this.multipartUploads.set(capability, {
        objectKey: input.objectKey,
        sessionId: input.sessionId,
        partNumber: part.partNumber,
        expectedSize: part.expectedSize,
        expiresAt,
      });
      return {
        partNumber: part.partNumber,
        kind: "handler" as const,
        capability,
        expiresAt: input.expiresAt,
      };
    });
  }

  async writeMultipartPart(input: {
    readonly capability: string;
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
    readonly partNumber: number;
    readonly contentType: string;
    readonly body: ReadableStream<Uint8Array>;
  }): Promise<{ readonly etag: string }> {
    this.pruneExpiredCapabilities();
    const prepared = this.multipartUploads.get(input.capability);
    if (
      prepared === undefined ||
      prepared.objectKey !== input.objectKey ||
      prepared.sessionId !== input.sessionId ||
      prepared.partNumber !== input.partNumber
    ) {
      throw new FilepackError("UPLOAD_CONFLICT");
    }
    const directory = await this.getDirectory();
    const sessionPath = multipartSessionPath(directory, input.sessionId);
    const finalPartPath = multipartPartPath(
      directory,
      input.sessionId,
      input.partNumber,
    );
    const stagedPath = join(
      directory,
      `.filepack-${randomBytes(18).toString("hex")}.stage`,
    );
    let handle: FileHandle | undefined;
    activeTransferPaths.add(stagedPath);
    try {
      handle = await openExclusive(stagedPath);
      const etag = await writeMultipartStream(
        handle,
        input.body,
        prepared.expectedSize,
      );
      await handle.sync();
      await handle.close();
      handle = undefined;
      await withObjectCoordinator(sessionPath, async () => {
        const session = await readMultipartSession(directory, input.sessionId);
        if (
          session === null ||
          session.objectKey !== input.objectKey ||
          session.contentType !== input.contentType ||
          prepared.expiresAt <= Date.now()
        ) {
          throw new FilepackError("UPLOAD_CONFLICT");
        }
        await rename(stagedPath, finalPartPath);
        this.multipartUploads.delete(input.capability);
      });
      return { etag };
    } catch (cause) {
      throw storageError(cause);
    } finally {
      await closeQuietly(handle);
      await unlinkQuietly(stagedPath);
      activeTransferPaths.delete(stagedPath);
    }
  }

  async completeMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
    readonly parts: readonly {
      readonly partNumber: number;
      readonly etag: string;
    }[];
  }): Promise<void> {
    validateObjectKey(input.objectKey);
    const directory = await this.getDirectory();
    const sessionPath = multipartSessionPath(directory, input.sessionId);
    const finalPath = objectPath(directory, input.objectKey);
    const suffix = randomBytes(18).toString("hex");
    const bodyPath = join(directory, `.filepack-${suffix}.body`);
    const stagedPath = join(directory, `.filepack-${suffix}.stage`);
    const manifestPath = join(
      directory,
      `.filepack-${randomBytes(18).toString("hex")}.stage`,
    );
    activeTransferPaths.add(bodyPath);
    activeTransferPaths.add(stagedPath);
    activeTransferPaths.add(manifestPath);
    let bodyHandle: FileHandle | undefined;
    let stagedHandle: FileHandle | undefined;
    let publication: PublicationReservation | undefined;
    try {
      publication = await reservePublication(finalPath);
      await withObjectCoordinator(sessionPath, async () => {
        let session = await readMultipartSession(directory, input.sessionId);
        if (session === null) {
          const existing = await this.openObject(input.objectKey);
          if (existing !== null) {
            await existing.handle.close();
            return;
          }
          throw new FilepackError("UPLOAD_CONFLICT");
        }
        if (session.objectKey !== input.objectKey || input.parts.length === 0) {
          throw new FilepackError("UPLOAD_CONFLICT");
        }
        if (session.completion !== undefined) {
          const finalState = await this.completedMultipartObjectState(
            input.objectKey,
            session.contentType,
            session.completion,
          );
          if (finalState === "match") {
            await removeMultipartSession(directory, input.sessionId);
            this.revokeMultipartCapabilities(input.sessionId);
            return;
          }
          if (finalState === "conflict") {
            throw new FilepackError("UPLOAD_CONFLICT");
          }
        }
        bodyHandle = await openExclusive(bodyPath);
        let size = 0;
        for (const [index, part] of input.parts.entries()) {
          if (part.partNumber !== index + 1) {
            throw new FilepackError("UPLOAD_PART_INVALID");
          }
          const partPath = multipartPartPath(
            directory,
            input.sessionId,
            part.partNumber,
          );
          const facts = await hashFile(partPath);
          if (facts.etag !== part.etag) {
            throw new FilepackError("UPLOAD_PART_CONFLICT");
          }
          await appendFile(bodyHandle, partPath);
          size += facts.size;
        }
        await bodyHandle.sync();
        await bodyHandle.close();
        bodyHandle = undefined;
        const assembled = await hashFile(bodyPath);
        if (
          session.completion !== undefined &&
          (session.completion.size !== assembled.size ||
            session.completion.etag !== assembled.etag)
        ) {
          throw new FilepackError("UPLOAD_PART_CONFLICT");
        }
        if (session.completion === undefined) {
          session = await persistMultipartCompletion(
            sessionPath,
            manifestPath,
            session,
            assembled,
          );
        }
        stagedHandle = await openExclusive(stagedPath);
        await writeHeader(stagedHandle, {
          version: 1,
          objectKey: input.objectKey,
          contentType: session.contentType,
          size,
        });
        await appendFile(stagedHandle, bodyPath);
        await stagedHandle.sync();
        await stagedHandle.close();
        stagedHandle = undefined;
        await publishObject(publication as PublicationReservation, async () => {
          try {
            await link(stagedPath, finalPath);
          } catch (cause) {
            if (
              !isNodeError(cause, "EEXIST") ||
              (await this.completedMultipartObjectState(
                input.objectKey,
                session.contentType,
                session.completion ?? assembled,
              )) !== "match"
            ) {
              throw cause;
            }
          }
        });
        await removeMultipartSession(directory, input.sessionId);
        this.revokeMultipartCapabilities(input.sessionId);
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
      await unlinkQuietly(manifestPath);
      activeTransferPaths.delete(bodyPath);
      activeTransferPaths.delete(stagedPath);
      activeTransferPaths.delete(manifestPath);
      if (publication !== undefined) {
        await releasePublication(publication);
      }
    }
  }

  async abortMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
  }): Promise<void> {
    validateObjectKey(input.objectKey);
    const directory = await this.getDirectory();
    const sessionPath = multipartSessionPath(directory, input.sessionId);
    try {
      await withObjectCoordinator(sessionPath, async () => {
        const session = await readMultipartSession(directory, input.sessionId);
        if (session === null) {
          this.revokeMultipartCapabilities(input.sessionId);
          return;
        }
        if (session.objectKey !== input.objectKey) {
          throw new FilepackError("UPLOAD_CONFLICT");
        }
        await removeMultipartSession(directory, input.sessionId);
        this.revokeMultipartCapabilities(input.sessionId);
      });
    } catch (cause) {
      throw storageError(cause);
    }
  }

  private async completedMultipartObjectState(
    objectKey: ObjectKey,
    contentType: string,
    expected: { readonly etag: string; readonly size: number },
  ): Promise<"absent" | "match" | "conflict"> {
    const existing = await this.openObject(objectKey);
    if (existing === null) {
      return "absent";
    }
    try {
      if (
        existing.header.contentType !== contentType ||
        existing.header.size !== expected.size
      ) {
        return "conflict";
      }
      return (await hashFileRegion(
        existing.handle,
        existing.bodyOffset,
        existing.header.size,
      )) === expected.etag
        ? "match"
        : "conflict";
    } finally {
      await existing.handle.close();
    }
  }

  private async openObject(objectKey: ObjectKey): Promise<OpenedObject | null> {
    const directory = await this.getDirectory();
    return openStoredObject(directory, objectKey);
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
    for (const [capability, prepared] of this.multipartUploads) {
      if (prepared.expiresAt <= now) {
        this.multipartUploads.delete(capability);
      }
    }
  }

  private revokeMultipartCapabilities(sessionId: string): void {
    for (const [capability, prepared] of this.multipartUploads) {
      if (prepared.sessionId === sessionId) {
        this.multipartUploads.delete(capability);
      }
    }
  }
}

interface SelectedRange {
  readonly start: number;
  readonly size: number;
  readonly contentRange?: {
    readonly start: number;
    readonly end: number;
    readonly total: number;
  };
}

function selectRange(
  total: number,
  range: DownloadRange | undefined,
): SelectedRange {
  if (range === undefined) {
    return { start: 0, size: total };
  }
  if (total === 0) {
    throw new FilepackError("RANGE_NOT_SATISFIABLE");
  }
  let start: number;
  let end: number;
  if (range.kind === "suffix") {
    if (!Number.isSafeInteger(range.length) || range.length <= 0) {
      throw new FilepackError("RANGE_NOT_SATISFIABLE");
    }
    start = Math.max(total - range.length, 0);
    end = total - 1;
  } else {
    if (!Number.isSafeInteger(range.start) || range.start >= total) {
      throw new FilepackError("RANGE_NOT_SATISFIABLE");
    }
    start = range.start;
    end = Math.min(range.end ?? total - 1, total - 1);
    if (end < start) {
      throw new FilepackError("RANGE_NOT_SATISFIABLE");
    }
  }
  return {
    start,
    size: end - start + 1,
    contentRange: { start, end, total },
  };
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
