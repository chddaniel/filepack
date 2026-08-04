import {
  authorizeFileAccess,
  authorizeUpload,
  type AuthorizeFile,
  validateActor,
} from "./authorization.js";
import type {
  ActiveUploadAttempt,
  AttemptForCompletion,
  FileId,
  FilepackActor,
  FilepackFile,
  IsoTimestamp,
  MultipartActiveUploadAttempt,
  MultipartPartReceipt,
  ObjectCleanupTarget,
  PendingFileRecord,
  ReadyFileRecord,
  SingleActiveUploadAttempt,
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
import type {
  DownloadDelivery,
  MultipartObjectStorage,
  ObjectStorage,
  PreparedMultipartPart,
} from "./object-storage.js";
import {
  normalizeInlineContentTypes,
  resolveDownloadDelivery,
} from "./download-policy.js";
import {
  getRuntimeRoute,
  parseRouteInput,
  type FilepackRouter,
  type RouteInput,
  validateFileDescriptors,
  validateRouter,
} from "./routes.js";
import {
  createDownloadDisposition,
  normalizeBasePath,
  serializeDownloadTarget,
  serializeUploadTarget,
  serializeUploadPartTarget,
  type UploadPartTarget,
  type UploadTarget,
} from "./targets.js";

const DEFAULT_UPLOAD_TTL_SECONDS = 900;
const DEFAULT_DOWNLOAD_TTL_SECONDS = 60;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;
const DEFAULT_MAINTENANCE_LIMIT = 100;
const DEFAULT_CLEANUP_LEASE_SECONDS = 60;
const DEFAULT_CLEANUP_SETTLEMENT_SECONDS = 604_800;
const DEFAULT_MULTIPART_THRESHOLD_BYTES = 100 * 1024 * 1024;
const DEFAULT_MULTIPART_PART_SIZE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MULTIPART_ATTEMPT_TTL_SECONDS = 24 * 60 * 60;
const MIN_MULTIPART_PART_SIZE_BYTES = 5 * 1024 * 1024;
const MAX_MULTIPART_PART_SIZE_BYTES = 5 * 1024 * 1024 * 1024;
const MAX_MULTIPART_PARTS = 10_000;
const MAX_MULTIPART_SIZE_BYTES = 5 * 1024 * 1024 * 1024 * 1024;
const MAX_PART_BATCH = 16;

/** Server policy for selecting and sizing provider-native multipart transfer. */
export interface MultipartOptions {
  /** Minimum file size that selects multipart. Defaults to 100 MiB. */
  readonly thresholdBytes?: number;
  /** Preferred non-final part size. Defaults to 8 MiB. */
  readonly partSizeBytes?: number;
  /** Durable multipart attempt lifetime. Defaults to 24 hours. */
  readonly attemptTtlSeconds?: number;
}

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
  /** Exact safe media MIME types permitted when inline delivery is requested. */
  readonly inlineContentTypes?: readonly string[];
  /** Marker settlement window after upload expiry. Defaults to 604800. */
  readonly cleanupSettlementSeconds?: number;
  /** Multipart policy, or `false` to keep every plan on single PUT. */
  readonly multipart?: false | MultipartOptions;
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

/** Safe owner-scoped upload lifecycle projection. */
export type UploadStatus =
  | {
      readonly state: "active";
      readonly fileId: FileId;
      readonly attemptId: UploadAttemptId;
      readonly expectedContentType: string;
      readonly expectedSize: number;
      readonly expiresAt: IsoTimestamp;
      readonly transfer:
        | { readonly kind: "single" }
        | {
            readonly kind: "multipart";
            readonly partSize: number;
            readonly partCount: number;
            readonly completedPartNumbers: readonly number[];
          };
    }
  | { readonly state: "completed"; readonly file: FilepackFile }
  | {
      readonly state: "terminal";
      readonly status: TerminalAttemptStatus;
    };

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

  /** Returns safe owner-scoped upload state for recovery. */
  getUploadStatus(input: {
    readonly actor: FilepackActor;
    readonly attemptId: UploadAttemptId;
  }): Promise<UploadStatus>;

  /** Creates short-lived browser targets for at most sixteen missing parts. */
  prepareUploadParts(input: {
    readonly actor: FilepackActor;
    readonly attemptId: UploadAttemptId;
    readonly partNumbers: readonly number[];
  }): Promise<{ readonly targets: readonly UploadPartTarget[] }>;

  /** Persists at most sixteen provider-issued part receipts idempotently. */
  recordUploadParts(input: {
    readonly actor: FilepackActor;
    readonly attemptId: UploadAttemptId;
    readonly parts: readonly MultipartPartReceipt[];
  }): Promise<UploadStatus>;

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
    readonly delivery?: DownloadDelivery;
  }): Promise<{
    readonly url: string;
    readonly expiresAt: IsoTimestamp;
    readonly delivery: DownloadDelivery;
  }>;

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
  const inlineContentTypes = normalizeInlineContentTypes(
    config.inlineContentTypes,
  );
  const cleanupSettlement = validateNonNegativeInteger(
    config.cleanupSettlementSeconds ?? DEFAULT_CLEANUP_SETTLEMENT_SECONDS,
  );
  const multipartPolicy = normalizeMultipartPolicy(config.multipart);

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
          const useMultipart =
            multipartPolicy !== null &&
            config.storage.multipart !== undefined &&
            descriptor.size >= multipartPolicy.thresholdBytes;
          const expiresAt = addSeconds(
            now,
            useMultipart ? multipartPolicy.attemptTtlSeconds : uploadTtl,
          );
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
          const commonAttempt: Omit<SingleActiveUploadAttempt, "transferKind"> =
            {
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
          const attempt: ActiveUploadAttempt = useMultipart
            ? createMultipartAttempt(
                commonAttempt,
                descriptor.size,
                multipartPolicy.partSizeBytes,
              )
            : { ...commonAttempt, transferKind: "single" };

          await callRecordStore(() =>
            config.records.createPending({ file, attempt }),
          );
          createdAttempts.push(attemptId);

          if (attempt.transferKind === "multipart") {
            plans.push({
              fileId,
              attemptId,
              target: {
                kind: "multipart",
                partSize: attempt.partSize,
                partCount: attempt.partCount,
                expiresAt,
              },
            });
          } else {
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
              await settleCleanup(config.storage, termination.cleanup);
            }
          }),
        );
        throw normalizeOperationalError(cause);
      }
    },

    async getUploadStatus(input) {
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
      if (
        lookup.state === "active" &&
        Date.parse(lookup.attempt.expiresAt) <= Date.now()
      ) {
        const result = await callRecordStore(() =>
          config.records.terminateAttempt({
            attemptId: input.attemptId,
            ownerId: input.actor.id,
            status: "expired",
            terminatedAt: nowIso(),
          }),
        );
        if (result?.state === "terminated") {
          await settleCleanup(config.storage, result.cleanup);
          return { state: "terminal", status: result.status };
        }
        if (result?.state === "completed") {
          return { state: "completed", file: toFilepackFile(result.file) };
        }
        throw new FilepackError("UPLOAD_ATTEMPT_NOT_FOUND");
      }
      return projectUploadStatus(lookup);
    },

    async prepareUploadParts(input) {
      validateActor(input.actor);
      const partNumbers = validatePartNumbers(input.partNumbers);
      const multipart = requireMultipartStorage(config.storage);
      let attempt = await requireActiveMultipartAttempt(
        config.records,
        config.storage,
        input.attemptId,
        input.actor.id,
      );
      attempt = await ensureMultipartSession(
        config.records,
        multipart,
        attempt,
        input.actor.id,
      );
      const completed = new Set(
        attempt.completedParts.map((part) => part.partNumber),
      );
      const parts = partNumbers.map((partNumber) => {
        if (partNumber > attempt.partCount || completed.has(partNumber)) {
          throw new FilepackError("UPLOAD_PART_INVALID");
        }
        return {
          partNumber,
          expectedSize: expectedPartSize(attempt, partNumber),
        };
      });
      const expiresAt = minTimestamp(
        addSeconds(nowIso(), uploadTtl),
        attempt.expiresAt,
      );
      const prepared = await callStorage(() =>
        multipart.prepareMultipartParts({
          objectKey: attempt.objectKey,
          sessionId: requireMultipartSession(attempt),
          parts,
          expiresAt,
        }),
      );
      validatePreparedParts(parts, prepared);
      return {
        targets: prepared.map((part) =>
          serializeUploadPartTarget(part, input.attemptId, basePath),
        ),
      };
    },

    async recordUploadParts(input) {
      validateActor(input.actor);
      const parts = validatePartReceipts(input.parts);
      await requireActiveMultipartAttempt(
        config.records,
        config.storage,
        input.attemptId,
        input.actor.id,
      );
      const result = await callRecordStore(() =>
        config.records.recordMultipartParts({
          attemptId: input.attemptId,
          ownerId: input.actor.id,
          parts,
        }),
      );
      if (result === null) {
        throw new FilepackError("UPLOAD_ATTEMPT_NOT_FOUND");
      }
      return projectUploadStatus(result);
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
        await settleCleanup(config.storage, lookup.cleanup);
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
          await settleCleanup(config.storage, termination.cleanup);
        }
        throw new FilepackError("UPLOAD_ATTEMPT_EXPIRED");
      }

      if (lookup.attempt.transferKind === "multipart") {
        const multipart = requireMultipartStorage(config.storage);
        const sessionId = requireMultipartSession(lookup.attempt);
        if (lookup.attempt.completedParts.length !== lookup.attempt.partCount) {
          throw new FilepackError("OBJECT_NOT_READY");
        }
        const parts = [...lookup.attempt.completedParts].sort(
          (left, right) => left.partNumber - right.partNumber,
        );
        if (parts.some((part, index) => part.partNumber !== index + 1)) {
          throw new FilepackError("OBJECT_NOT_READY");
        }
        try {
          await callStorage(() =>
            multipart.completeMultipartUpload({
              objectKey: lookup.attempt.objectKey,
              sessionId,
              parts,
            }),
          );
        } catch (cause) {
          if (
            !isFilepackError(cause) ||
            cause.code !== "UPLOAD_ATTEMPT_FAILED"
          ) {
            throw cause;
          }
          const termination = await callRecordStore(() =>
            config.records.terminateAttempt({
              attemptId: input.attemptId,
              ownerId: input.actor.id,
              status: "failed",
              terminatedAt: now,
            }),
          );
          if (termination === null) {
            throw new FilepackError("UPLOAD_ATTEMPT_NOT_FOUND");
          }
          if (termination.state === "completed") {
            return toFilepackFile(termination.file);
          }
          await settleCleanup(config.storage, termination.cleanup);
          throw terminalAttemptError(termination.status);
        }
      }

      const inspected = await callStorage(() =>
        config.storage.inspectObject({ objectKey: lookup.attempt.objectKey }),
      );
      if (inspected === null) {
        if (lookup.attempt.transferKind === "multipart") {
          const termination = await callRecordStore(() =>
            config.records.terminateAttempt({
              attemptId: input.attemptId,
              ownerId: input.actor.id,
              status: "failed",
              terminatedAt: now,
            }),
          );
          if (termination === null) {
            throw new FilepackError("UPLOAD_ATTEMPT_NOT_FOUND");
          }
          if (termination.state === "completed") {
            return toFilepackFile(termination.file);
          }
          await settleCleanup(config.storage, termination.cleanup);
          throw terminalAttemptError(termination.status);
        }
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
          await settleCleanup(config.storage, termination.cleanup);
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
        await settleCleanup(config.storage, completion.cleanup);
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
      await settleCleanup(config.storage, result.cleanup);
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
      const delivery = resolveDownloadDelivery(
        input.delivery,
        file.contentType,
        inlineContentTypes,
      );
      const expiresAt = addSeconds(nowIso(), downloadTtl);
      const prepared = await callStorage(() =>
        config.storage.prepareDownload({
          objectKey: file.objectKey,
          contentDisposition: createDownloadDisposition(file.name, delivery),
          delivery,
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
        await settleCleanup(config.storage, deletion.cleanup);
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

async function settleCleanup(
  storage: ObjectStorage,
  cleanup: ObjectCleanupTarget,
): Promise<void> {
  if (cleanup.multipartSessionId !== undefined) {
    const multipart = requireMultipartStorage(storage);
    const sessionId = cleanup.multipartSessionId;
    await callStorage(() =>
      multipart.abortMultipartUpload({
        objectKey: cleanup.objectKey,
        sessionId,
      }),
    );
  }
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
        if (claim.multipartSessionId !== undefined) {
          const multipart = requireMultipartStorage(storage);
          await multipart.abortMultipartUpload({
            objectKey: claim.objectKey,
            sessionId: claim.multipartSessionId,
          });
        }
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

function normalizeMultipartPolicy(
  value: false | MultipartOptions | undefined,
): {
  readonly thresholdBytes: number;
  readonly partSizeBytes: number;
  readonly attemptTtlSeconds: number;
} | null {
  if (value === false) {
    return null;
  }
  if (value !== undefined && (typeof value !== "object" || value === null)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  const thresholdBytes = validatePositiveInteger(
    value?.thresholdBytes ?? DEFAULT_MULTIPART_THRESHOLD_BYTES,
  );
  const partSizeBytes = validatePositiveInteger(
    value?.partSizeBytes ?? DEFAULT_MULTIPART_PART_SIZE_BYTES,
  );
  const attemptTtlSeconds = validatePositiveInteger(
    value?.attemptTtlSeconds ?? DEFAULT_MULTIPART_ATTEMPT_TTL_SECONDS,
  );
  if (
    partSizeBytes < MIN_MULTIPART_PART_SIZE_BYTES ||
    partSizeBytes > MAX_MULTIPART_PART_SIZE_BYTES
  ) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  return { thresholdBytes, partSizeBytes, attemptTtlSeconds };
}

function createMultipartAttempt(
  common: Omit<ActiveUploadAttempt, "transferKind">,
  size: number,
  preferredPartSize: number,
): MultipartActiveUploadAttempt {
  if (size > MAX_MULTIPART_SIZE_BYTES) {
    throw new FilepackError("FILE_TOO_LARGE");
  }
  const minimumForCount = Math.ceil(size / MAX_MULTIPART_PARTS);
  const partSize = Math.max(preferredPartSize, minimumForCount);
  if (partSize > MAX_MULTIPART_PART_SIZE_BYTES) {
    throw new FilepackError("FILE_TOO_LARGE");
  }
  const partCount = Math.ceil(size / partSize);
  if (partCount < 1 || partCount > MAX_MULTIPART_PARTS) {
    throw new FilepackError("FILE_TOO_LARGE");
  }
  return {
    ...common,
    transferKind: "multipart",
    partSize,
    partCount,
    completedParts: [],
  };
}

function projectUploadStatus(
  lookup: Exclude<AttemptForCompletion, null>,
): UploadStatus {
  if (lookup.state === "completed") {
    return { state: "completed", file: toFilepackFile(lookup.file) };
  }
  if (lookup.state === "terminal") {
    return { state: "terminal", status: lookup.status };
  }
  const attempt = lookup.attempt;
  return {
    state: "active",
    fileId: attempt.fileId,
    attemptId: attempt.id,
    expectedContentType: attempt.expectedContentType,
    expectedSize: attempt.expectedSize,
    expiresAt: attempt.expiresAt,
    transfer:
      attempt.transferKind === "single"
        ? { kind: "single" }
        : {
            kind: "multipart",
            partSize: attempt.partSize,
            partCount: attempt.partCount,
            completedPartNumbers: attempt.completedParts.map(
              (part) => part.partNumber,
            ),
          },
  };
}

function requireMultipartStorage(
  storage: ObjectStorage,
): MultipartObjectStorage {
  if (storage.multipart === undefined) {
    throw new FilepackError("UPLOAD_CONFLICT");
  }
  return storage.multipart;
}

async function requireActiveMultipartAttempt(
  records: FileRecordStore,
  storage: ObjectStorage,
  attemptId: UploadAttemptId,
  ownerId: string,
): Promise<MultipartActiveUploadAttempt> {
  const lookup = await callRecordStore(() =>
    records.getAttemptForCompletion({ attemptId, ownerId }),
  );
  if (lookup === null) {
    throw new FilepackError("UPLOAD_ATTEMPT_NOT_FOUND");
  }
  if (lookup.state === "completed") {
    throw new FilepackError("UPLOAD_CONFLICT");
  }
  if (lookup.state === "terminal") {
    await settleCleanup(storage, lookup.cleanup);
    throw terminalAttemptError(lookup.status);
  }
  if (Date.parse(lookup.attempt.expiresAt) <= Date.now()) {
    const result = await callRecordStore(() =>
      records.terminateAttempt({
        attemptId,
        ownerId,
        status: "expired",
        terminatedAt: nowIso(),
      }),
    );
    if (result?.state === "terminated") {
      await settleCleanup(storage, result.cleanup);
    }
    throw new FilepackError("UPLOAD_ATTEMPT_EXPIRED");
  }
  if (lookup.attempt.transferKind !== "multipart") {
    throw new FilepackError("UPLOAD_CONFLICT");
  }
  return lookup.attempt;
}

async function ensureMultipartSession(
  records: FileRecordStore,
  storage: MultipartObjectStorage,
  attempt: MultipartActiveUploadAttempt,
  ownerId: string,
): Promise<MultipartActiveUploadAttempt> {
  if (attempt.multipartSessionId !== undefined) {
    return attempt;
  }
  const candidate = await callStorage(() =>
    storage.createMultipartUpload({
      objectKey: attempt.objectKey,
      contentType: attempt.expectedContentType,
    }),
  );
  if (candidate.sessionId.length === 0) {
    throw new FilepackError("STORAGE_UNAVAILABLE");
  }
  let attached: AttemptForCompletion;
  try {
    attached = await callRecordStore(() =>
      records.attachMultipartSession({
        attemptId: attempt.id,
        ownerId,
        sessionId: candidate.sessionId,
      }),
    );
  } catch (cause) {
    await storage
      .abortMultipartUpload({
        objectKey: attempt.objectKey,
        sessionId: candidate.sessionId,
      })
      .catch(() => undefined);
    throw cause;
  }
  const winnerSessionId =
    attached?.state === "active" &&
    attached.attempt.transferKind === "multipart"
      ? attached.attempt.multipartSessionId
      : undefined;
  if (winnerSessionId !== candidate.sessionId) {
    await callStorage(() =>
      storage.abortMultipartUpload({
        objectKey: attempt.objectKey,
        sessionId: candidate.sessionId,
      }),
    );
  }
  if (attached === null) {
    throw new FilepackError("UPLOAD_ATTEMPT_NOT_FOUND");
  }
  if (attached.state === "completed") {
    throw new FilepackError("UPLOAD_CONFLICT");
  }
  if (attached.state === "terminal") {
    throw terminalAttemptError(attached.status);
  }
  if (
    attached.attempt.transferKind !== "multipart" ||
    attached.attempt.multipartSessionId === undefined
  ) {
    throw new FilepackError("UPLOAD_CONFLICT");
  }
  return attached.attempt;
}

function requireMultipartSession(
  attempt: MultipartActiveUploadAttempt,
): string {
  if (attempt.multipartSessionId === undefined) {
    throw new FilepackError("OBJECT_NOT_READY");
  }
  return attempt.multipartSessionId;
}

function validatePartNumbers(value: readonly number[]): readonly number[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_PART_BATCH
  ) {
    throw new FilepackError("UPLOAD_PART_INVALID");
  }
  const unique = new Set<number>();
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      throw new FilepackError("UPLOAD_PART_INVALID");
    }
    const partNumber: unknown = value[index];
    if (
      typeof partNumber !== "number" ||
      !Number.isSafeInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > MAX_MULTIPART_PARTS ||
      unique.has(partNumber)
    ) {
      throw new FilepackError("UPLOAD_PART_INVALID");
    }
    unique.add(partNumber);
  }
  return [...unique];
}

function validatePartReceipts(
  value: readonly MultipartPartReceipt[],
): readonly MultipartPartReceipt[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_PART_BATCH
  ) {
    throw new FilepackError("UPLOAD_PART_INVALID");
  }
  const parts: MultipartPartReceipt[] = [];
  const partNumbers: number[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) {
      throw new FilepackError("UPLOAD_PART_INVALID");
    }
    const part: unknown = value[index];
    if (
      typeof part !== "object" ||
      part === null ||
      !("partNumber" in part) ||
      !("etag" in part) ||
      typeof part.partNumber !== "number" ||
      typeof part.etag !== "string" ||
      part.etag.length === 0 ||
      part.etag.length > 1_024 ||
      /[^\u0020-\u007E]/u.test(part.etag)
    ) {
      throw new FilepackError("UPLOAD_PART_INVALID");
    }
    partNumbers.push(part.partNumber);
    parts.push({ partNumber: part.partNumber, etag: part.etag });
  }
  validatePartNumbers(partNumbers);
  return parts;
}

function expectedPartSize(
  attempt: MultipartActiveUploadAttempt,
  partNumber: number,
): number {
  return partNumber === attempt.partCount
    ? attempt.expectedSize - attempt.partSize * (attempt.partCount - 1)
    : attempt.partSize;
}

function validatePreparedParts(
  expected: readonly { readonly partNumber: number }[],
  prepared: readonly PreparedMultipartPart[],
): void {
  if (
    prepared.length !== expected.length ||
    prepared.some(
      (part, index) => part.partNumber !== expected[index]?.partNumber,
    )
  ) {
    throw new FilepackError("STORAGE_UNAVAILABLE");
  }
}

function minTimestamp(left: IsoTimestamp, right: IsoTimestamp): IsoTimestamp {
  return Date.parse(left) <= Date.parse(right) ? left : right;
}
