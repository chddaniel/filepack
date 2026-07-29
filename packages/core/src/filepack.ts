import {
  authorizeFileAccess,
  authorizeUpload,
  type AuthorizeFile,
  validateActor,
} from "./authorization.js";
import type {
  ActiveUploadAttempt,
  FileId,
  FilepackActor,
  FilepackFile,
  IsoTimestamp,
  ObjectCleanupTarget,
  PendingFileRecord,
  ReadyFileRecord,
  TerminalAttemptStatus,
  UploadAttemptId,
  UploadFileDescriptor,
} from "./domain.js";
import { toFilepackFile } from "./domain.js";
import {
  asRecordStoreError,
  asStorageError,
  FilepackError,
  isFilepackError,
} from "./errors.js";
import type {
  FileRecordStore,
  ObjectCleanupClaim,
} from "./file-record-store.js";
import {
  createFilepackHandler,
  type FilepackHandler,
  type FilepackHandlerOptions,
} from "./handler.js";
import {
  generateFileId,
  generateObjectKey,
  generateUploadAttemptId,
} from "./ids.js";
import type { ObjectStorage } from "./object-storage.js";
import {
  getRuntimeRoute,
  parseRouteInput,
  type FilepackRouter,
  type RouteInput,
  validateFileDescriptors,
  validateRouter,
} from "./routes.js";
import {
  createAttachmentDisposition,
  normalizeBasePath,
  serializeDownloadTarget,
  serializeUploadTarget,
  type UploadTarget,
} from "./targets.js";

const DEFAULT_UPLOAD_TTL_SECONDS = 900;
const DEFAULT_DOWNLOAD_TTL_SECONDS = 60;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;
const DEFAULT_MAINTENANCE_LIMIT = 100;
const DEFAULT_CLEANUP_LEASE_SECONDS = 60;
const DEFAULT_CLEANUP_SETTLEMENT_SECONDS = 604_800;

/** Dependencies and instance-level policy for a Filepack core API. */
export interface FilepackConfig<TRouter extends FilepackRouter> {
  /** Upload routes available through this instance. */
  readonly routes: TRouter;
  /** Host-provided object storage adapter. */
  readonly storage: ObjectStorage;
  /** Host-provided semantic file record store. */
  readonly records: FileRecordStore;
  /** Optional global file authorization; defaults to owner-only access. */
  readonly authorizeFile?: AuthorizeFile;
  /** Same-origin handler base path. Defaults to `/api/filepack`. */
  readonly basePath?: string;
  /** Upload target lifetime in seconds. Defaults to 900. */
  readonly uploadTargetTtlSeconds?: number;
  /** Download target lifetime in seconds. Defaults to 60. */
  readonly downloadTargetTtlSeconds?: number;
  /** Marker settlement window after upload expiry. Defaults to 604800. */
  readonly cleanupSettlementSeconds?: number;
}

/** Server-created record identity and short-lived object transfer target. */
export interface UploadPlan {
  /** Stable identity of the pending file record. */
  readonly fileId: FileId;
  /** Opaque identity used to complete or abort this transfer. */
  readonly attemptId: UploadAttemptId;
  /** Short-lived browser PUT target. */
  readonly target: UploadTarget;
}

/** Framework-neutral direct server API for the Filepack file lifecycle. */
export interface FilepackApi<TRouter extends FilepackRouter> {
  /** Creates a Web-standard handler bound to this Filepack instance. */
  handler(options: FilepackHandlerOptions): FilepackHandler;

  /** Validates and authorizes descriptors before creating upload plans. */
  createUploadPlans<TRoute extends keyof TRouter & string>(input: {
    readonly actor: FilepackActor;
    readonly route: TRoute;
    readonly routeInput: RouteInput<TRouter[TRoute]>;
    readonly files: readonly UploadFileDescriptor[];
  }): Promise<readonly UploadPlan[]>;

  /** Verifies stored object properties and atomically readies a file. */
  completeUpload(input: {
    readonly actor: FilepackActor;
    readonly attemptId: UploadAttemptId;
  }): Promise<FilepackFile>;

  /** Terminates an active upload attempt idempotently. */
  abortUpload(input: {
    readonly actor: FilepackActor;
    readonly attemptId: UploadAttemptId;
  }): Promise<{ readonly status: "aborted" }>;

  /** Returns authorized metadata for one ready file. */
  getFile(input: {
    readonly actor: FilepackActor;
    readonly fileId: FileId;
  }): Promise<FilepackFile>;

  /** Lists ready files owned by the authenticated actor. */
  listFiles(input: {
    readonly actor: FilepackActor;
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<{
    readonly files: readonly FilepackFile[];
    readonly nextCursor?: string;
  }>;

  /** Authorizes and prepares an attachment-only file download. */
  prepareFileDownload(input: {
    readonly actor: FilepackActor;
    readonly fileId: FileId;
  }): Promise<{ readonly url: string; readonly expiresAt: IsoTimestamp }>;

  /** Authorizes and tombstones a ready file idempotently. */
  deleteFile(input: {
    readonly actor: FilepackActor;
    readonly fileId: FileId;
  }): Promise<{ readonly status: "deleted" }>;

  /** Expires stale upload attempts and enqueues cleanup. */
  reapExpiredUploads(input?: {
    readonly limit?: number;
  }): Promise<{ readonly expired: number }>;

  /** Claims, deletes, and acknowledges durable object cleanup work. */
  runObjectCleanup(input?: {
    readonly limit?: number;
    readonly leaseSeconds?: number;
  }): Promise<{
    readonly claimed: number;
    readonly sealed: number;
    readonly deferred: number;
    readonly deleted: number;
    readonly failed: number;
  }>;

  /** Detects ready records whose corresponding object is absent. */
  reconcileReadyFiles(input?: {
    readonly cursor?: string;
    readonly limit?: number;
  }): Promise<{
    readonly checked: number;
    readonly missingFileIds: readonly FileId[];
    readonly nextCursor?: string;
  }>;
}

/** Creates a validated Filepack lifecycle API from host-owned adapters. */
export function createFilepack<const TRouter extends FilepackRouter>(
  config: FilepackConfig<TRouter>,
): FilepackApi<TRouter> {
  validateRouter(config.routes);
  const basePath = normalizeBasePath(config.basePath);
  const uploadTtl = validatePositiveInteger(
    config.uploadTargetTtlSeconds ?? DEFAULT_UPLOAD_TTL_SECONDS,
  );
  const downloadTtl = validatePositiveInteger(
    config.downloadTargetTtlSeconds ?? DEFAULT_DOWNLOAD_TTL_SECONDS,
  );
  const cleanupSettlement = validateNonNegativeInteger(
    config.cleanupSettlementSeconds ?? DEFAULT_CLEANUP_SETTLEMENT_SECONDS,
  );

  const api: FilepackApi<TRouter> = {
    handler(options) {
      return createFilepackHandler(
        {
          api,
          storage: config.storage,
          records: config.records,
          instanceBasePath: basePath,
          apiForBasePath: (handlerBasePath) =>
            createFilepack({ ...config, basePath: handlerBasePath }),
        },
        options,
      );
    },
    async createUploadPlans(input) {
      validateActor(input.actor);
      const routeDefinition = getRuntimeRoute(config.routes, input.route);
      const files = validateFileDescriptors(routeDefinition, input.files);
      const parsed = await parseRouteInput(routeDefinition, input.routeInput);
      await authorizeUpload(routeDefinition, input.actor, parsed.input, files);

      const plans: UploadPlan[] = [];
      const createdAttempts: UploadAttemptId[] = [];
      try {
        for (const descriptor of files) {
          const now = nowIso();
          const fileId = generateFileId();
          const attemptId = generateUploadAttemptId();
          const objectKey = generateObjectKey();
          const expiresAt = addSeconds(now, uploadTtl);
          const file: PendingFileRecord = {
            id: fileId,
            ownerId: input.actor.id,
            route: input.route,
            status: "pending",
            name: descriptor.name,
            declaredContentType: descriptor.type,
            declaredSize: descriptor.size,
            routeMetadata: parsed.metadata,
            createdAt: now,
            updatedAt: now,
          };
          const attempt: ActiveUploadAttempt = {
            id: attemptId,
            fileId,
            ownerId: input.actor.id,
            status: "active",
            objectKey,
            expectedContentType: descriptor.type,
            expectedSize: descriptor.size,
            createdAt: now,
            expiresAt,
            deleteAfter: addSeconds(expiresAt, cleanupSettlement),
          };

          await callRecordStore(() =>
            config.records.createPending({ file, attempt }),
          );
          createdAttempts.push(attemptId);

          const prepared = await callStorage(() =>
            config.storage.prepareUpload({
              objectKey,
              contentType: descriptor.type,
              expiresAt,
            }),
          );
          plans.push({
            fileId,
            attemptId,
            target: serializeUploadTarget(prepared, attemptId, basePath),
          });
        }
        return plans;
      } catch (cause) {
        await Promise.allSettled(
          createdAttempts.map(async (attemptId) => {
            const termination = await config.records.terminateAttempt({
              attemptId,
              ownerId: input.actor.id,
              status: "failed",
              terminatedAt: nowIso(),
            });
            if (termination?.state === "terminated") {
              await config.storage.sealObject({
                objectKey: termination.cleanup.objectKey,
              });
            }
          }),
        );
        throw normalizeOperationalError(cause);
      }
    },

    async completeUpload(input) {
      validateActor(input.actor);
      const lookup = await callRecordStore(() =>
        config.records.getAttemptForCompletion({
          attemptId: input.attemptId,
          ownerId: input.actor.id,
        }),
      );
      if (lookup === null) {
        throw new FilepackError("UPLOAD_ATTEMPT_NOT_FOUND");
      }
      if (lookup.state === "completed") {
        return toFilepackFile(lookup.file);
      }
      if (lookup.state === "terminal") {
        await sealCleanup(config.storage, lookup.cleanup);
        throw terminalAttemptError(lookup.status);
      }

      const now = nowIso();
      if (Date.parse(lookup.attempt.expiresAt) <= Date.parse(now)) {
        const termination = await callRecordStore(() =>
          config.records.terminateAttempt({
            attemptId: input.attemptId,
            ownerId: input.actor.id,
            status: "expired",
            terminatedAt: now,
          }),
        );
        if (termination?.state === "completed") {
          return toFilepackFile(termination.file);
        }
        if (termination?.state === "terminated") {
          await sealCleanup(config.storage, termination.cleanup);
        }
        throw new FilepackError("UPLOAD_ATTEMPT_EXPIRED");
      }

      const inspected = await callStorage(() =>
        config.storage.inspectObject({ objectKey: lookup.attempt.objectKey }),
      );
      if (inspected === null) {
        throw new FilepackError("OBJECT_NOT_READY");
      }
      const contentType =
        typeof inspected.contentType === "string"
          ? inspected.contentType.toLowerCase()
          : null;
      if (
        contentType !== lookup.attempt.expectedContentType ||
        inspected.size !== lookup.attempt.expectedSize
      ) {
        const termination = await callRecordStore(() =>
          config.records.terminateAttempt({
            attemptId: input.attemptId,
            ownerId: input.actor.id,
            status: "failed",
            terminatedAt: now,
          }),
        );
        if (termination?.state === "completed") {
          return toFilepackFile(termination.file);
        }
        if (termination?.state === "terminated") {
          await sealCleanup(config.storage, termination.cleanup);
        }
        throw new FilepackError("OBJECT_MISMATCH");
      }

      const completion = await callRecordStore(() =>
        config.records.completeAttempt({
          attemptId: input.attemptId,
          ownerId: input.actor.id,
          object: {
            objectKey: lookup.attempt.objectKey,
            contentType,
            size: inspected.size,
          },
          completedAt: now,
        }),
      );
      if (completion === null) {
        throw new FilepackError("UPLOAD_ATTEMPT_NOT_FOUND");
      }
      if (completion.state === "terminal") {
        await sealCleanup(config.storage, completion.cleanup);
        throw terminalAttemptError(completion.status);
      }
      return toFilepackFile(completion.file);
    },

    async abortUpload(input) {
      validateActor(input.actor);
      const result = await callRecordStore(() =>
        config.records.terminateAttempt({
          attemptId: input.attemptId,
          ownerId: input.actor.id,
          status: "aborted",
          terminatedAt: nowIso(),
        }),
      );
      if (result === null) {
        throw new FilepackError("UPLOAD_ATTEMPT_NOT_FOUND");
      }
      if (result.state === "completed") {
        throw new FilepackError("UPLOAD_CONFLICT");
      }
      await sealCleanup(config.storage, result.cleanup);
      if (result.status !== "aborted") {
        throw terminalAttemptError(result.status);
      }
      return { status: "aborted" };
    },

    async getFile(input) {
      validateActor(input.actor);
      const file = await getReadyFile(config.records, input.fileId);
      await authorizeFileAccess(
        config.authorizeFile,
        input.actor,
        file,
        "readMetadata",
      );
      return toFilepackFile(file);
    },

    async listFiles(input) {
      validateActor(input.actor);
      const limit = validatePageLimit(input.limit ?? DEFAULT_PAGE_LIMIT);
      const page = await callRecordStore(() =>
        config.records.listReadyFilesByOwner({
          ownerId: input.actor.id,
          cursor: input.cursor,
          limit,
        }),
      );
      return {
        files: page.files.map(toFilepackFile),
        nextCursor: page.nextCursor,
      };
    },

    async prepareFileDownload(input) {
      validateActor(input.actor);
      const file = await getReadyFile(config.records, input.fileId);
      await authorizeFileAccess(
        config.authorizeFile,
        input.actor,
        file,
        "download",
      );
      const expiresAt = addSeconds(nowIso(), downloadTtl);
      const prepared = await callStorage(() =>
        config.storage.prepareDownload({
          objectKey: file.objectKey,
          contentDisposition: createAttachmentDisposition(file.name),
          expiresAt,
        }),
      );
      return serializeDownloadTarget(prepared, basePath);
    },

    async deleteFile(input) {
      validateActor(input.actor);
      const existing = await callRecordStore(() =>
        config.records.getReadyFile({ fileId: input.fileId }),
      );
      if (existing !== null) {
        await authorizeFileAccess(
          config.authorizeFile,
          input.actor,
          existing,
          "delete",
        );
      }
      const deletion = await callRecordStore(() =>
        config.records.markReadyFileDeleted({
          fileId: input.fileId,
          deletedAt: nowIso(),
        }),
      );
      if (deletion !== null) {
        await sealCleanup(config.storage, deletion.cleanup);
      }
      return { status: "deleted" };
    },

    async reapExpiredUploads(input = {}) {
      const limit = validateMaintenanceLimit(
        input.limit ?? DEFAULT_MAINTENANCE_LIMIT,
      );
      const now = nowIso();
      const claims = await callRecordStore(() =>
        config.records.claimExpiredAttempts({
          now,
          leaseExpiresAt: addSeconds(now, DEFAULT_CLEANUP_LEASE_SECONDS),
          limit,
        }),
      );
      await processCleanupClaims(config.storage, config.records, claims);
      return { expired: claims.length };
    },

    async runObjectCleanup(input = {}) {
      const limit = validateMaintenanceLimit(
        input.limit ?? DEFAULT_MAINTENANCE_LIMIT,
      );
      const leaseSeconds = validatePositiveInteger(
        input.leaseSeconds ?? DEFAULT_CLEANUP_LEASE_SECONDS,
      );
      const now = nowIso();
      const claims = await callRecordStore(() =>
        config.records.claimObjectCleanup({
          now,
          leaseExpiresAt: addSeconds(now, leaseSeconds),
          limit,
        }),
      );

      const result = await processCleanupClaims(
        config.storage,
        config.records,
        claims,
      );
      return { claimed: claims.length, ...result };
    },

    async reconcileReadyFiles(input = {}) {
      const limit = validateMaintenanceLimit(
        input.limit ?? DEFAULT_MAINTENANCE_LIMIT,
      );
      const page = await callRecordStore(() =>
        config.records.listReadyFilesForReconciliation({
          cursor: input.cursor,
          limit,
        }),
      );
      const missingFileIds: FileId[] = [];
      for (const file of page.files) {
        const object = await callStorage(() =>
          config.storage.inspectObject({ objectKey: file.objectKey }),
        );
        if (object === null) {
          missingFileIds.push(file.id);
        }
      }
      return {
        checked: page.files.length,
        missingFileIds,
        nextCursor: page.nextCursor,
      };
    },
  };
  return api;
}

async function getReadyFile(
  records: FileRecordStore,
  fileId: FileId,
): Promise<ReadyFileRecord> {
  const file = await callRecordStore(() => records.getReadyFile({ fileId }));
  if (file === null) {
    throw new FilepackError("FILE_NOT_FOUND");
  }
  return file;
}

async function sealCleanup(
  storage: ObjectStorage,
  cleanup: ObjectCleanupTarget,
): Promise<void> {
  await callStorage(() => storage.sealObject({ objectKey: cleanup.objectKey }));
  if (Date.parse(nowIso()) >= Date.parse(cleanup.deleteAfter)) {
    await callStorage(() =>
      storage.deleteObject({ objectKey: cleanup.objectKey }),
    );
  }
}

async function processCleanupClaims(
  storage: ObjectStorage,
  records: FileRecordStore,
  claims: readonly ObjectCleanupClaim[],
): Promise<{
  readonly sealed: number;
  readonly deferred: number;
  readonly deleted: number;
  readonly failed: number;
}> {
  let sealed = 0;
  let deferred = 0;
  let deleted = 0;
  let failed = 0;
  for (const claim of claims) {
    try {
      if (claim.sealedAt === undefined) {
        await storage.sealObject({ objectKey: claim.objectKey });
        sealed += 1;
        const sealedAt = nowIso();
        if (Date.parse(sealedAt) < Date.parse(claim.deleteAfter)) {
          const didDefer = await records.deferObjectCleanup({
            claimId: claim.claimId,
            deferredAt: sealedAt,
          });
          if (didDefer) {
            deferred += 1;
          } else {
            failed += 1;
          }
          continue;
        }
      }

      await storage.deleteObject({ objectKey: claim.objectKey });
      const completed = await records.completeObjectCleanup({
        claimId: claim.claimId,
        completedAt: nowIso(),
      });
      if (completed) {
        deleted += 1;
      } else {
        failed += 1;
      }
    } catch {
      failed += 1;
    }
  }
  return { sealed, deferred, deleted, failed };
}

function terminalAttemptError(status: TerminalAttemptStatus): FilepackError {
  const code = {
    aborted: "UPLOAD_ATTEMPT_ABORTED",
    failed: "UPLOAD_ATTEMPT_FAILED",
    expired: "UPLOAD_ATTEMPT_EXPIRED",
  } as const;
  return new FilepackError(code[status]);
}

async function callStorage<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    throw asStorageError(cause);
  }
}

async function callRecordStore<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (cause) {
    throw asRecordStoreError(cause);
  }
}

function normalizeOperationalError(cause: unknown): FilepackError {
  return isFilepackError(cause)
    ? cause
    : new FilepackError("INTERNAL_ERROR", { cause });
}

function nowIso(): IsoTimestamp {
  return new Date().toISOString();
}

function addSeconds(timestamp: IsoTimestamp, seconds: number): IsoTimestamp {
  return new Date(Date.parse(timestamp) + seconds * 1000).toISOString();
}

function validatePositiveInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  return value;
}

function validateNonNegativeInteger(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  return value;
}

function validatePageLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_PAGE_LIMIT) {
    throw new FilepackError("INVALID_FILE_DESCRIPTOR");
  }
  return value;
}

function validateMaintenanceLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  return value;
}
