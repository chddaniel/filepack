import type {
  ActiveUploadAttempt,
  AttemptForCompletion,
  DeletedFileRecord,
  DownloadBody,
  DownloadRange,
  DownloadDelivery,
  FileId,
  FileRecord,
  FileRecordStore,
  IsoTimestamp,
  MultipartObjectStorage,
  MultipartPartInput,
  MultipartPartReceipt,
  ObjectCleanupClaim,
  ObjectCleanupTarget,
  ObjectKey,
  ObjectStorage,
  PendingFileRecord,
  PreparedDownload,
  PreparedUpload,
  ReadyFilePage,
  ReadyFileRecord,
  TerminalAttemptStatus,
  UploadAttemptId,
} from "../src/index.js";
import { FilepackError } from "../src/index.js";
import type {
  DirectPreparedDownload,
  DirectPreparedUpload,
} from "../src/testing/index.js";

interface StoredObject {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

interface UploadCapability {
  readonly objectKey: ObjectKey;
  readonly expectedContentType: string;
  readonly expiresAt: IsoTimestamp;
}

interface DownloadCapability {
  readonly objectKey: ObjectKey;
  readonly delivery: DownloadDelivery;
  readonly expiresAt: IsoTimestamp;
}

interface FakeMultipartSession {
  readonly objectKey: ObjectKey;
  readonly contentType: string;
  readonly parts: Map<
    number,
    { readonly bytes: Uint8Array; readonly etag: string }
  >;
}

interface FakeMultipartCapability {
  readonly objectKey: ObjectKey;
  readonly sessionId: string;
  readonly partNumber: number;
  readonly expectedSize: number;
  readonly expiresAt: IsoTimestamp;
}

/** Deterministic private ObjectStorage implementation used by M1 contract tests. */
export class FakeObjectStorage implements ObjectStorage {
  readonly multipart: MultipartObjectStorage = this;
  readonly objects = new Map<ObjectKey, StoredObject>();
  readonly deletedObjectKeys: ObjectKey[] = [];
  readonly sealedObjectKeys: ObjectKey[] = [];
  readonly preparedDownloads: Array<{
    readonly objectKey: ObjectKey;
    readonly contentDisposition: string;
    readonly delivery: DownloadDelivery;
  }> = [];

  uploadKind: "direct" | "handler" = "handler";
  downloadKind: "direct" | "handler" = "handler";
  nextDownloadCapability: string | undefined;
  failPrepareUpload = false;
  failDelete = false;
  failSeal = false;

  private readonly uploads = new Map<string, UploadCapability>();
  private readonly downloads = new Map<string, DownloadCapability>();
  private readonly multipartSessions = new Map<string, FakeMultipartSession>();
  private readonly multipartCapabilities = new Map<
    string,
    FakeMultipartCapability
  >();
  private capabilitySequence = 0;

  async prepareUpload(input: {
    readonly objectKey: ObjectKey;
    readonly contentType: string;
    readonly expiresAt: IsoTimestamp;
  }): Promise<PreparedUpload> {
    if (this.failPrepareUpload) {
      throw new Error("prepare upload failed");
    }
    if (this.uploadKind === "direct") {
      return {
        kind: "direct",
        url: `https://storage.test/upload/${input.objectKey}`,
        method: "PUT",
        headers: {
          "content-type": input.contentType,
          "if-none-match": "*",
        },
        expiresAt: input.expiresAt,
      };
    }

    const capability = this.nextCapability("upload");
    this.uploads.set(capability, {
      objectKey: input.objectKey,
      expectedContentType: input.contentType,
      expiresAt: input.expiresAt,
    });
    return { kind: "handler", capability, expiresAt: input.expiresAt };
  }

  async writeObject(input: {
    readonly capability: string;
    readonly contentType: string;
    readonly body: ReadableStream<Uint8Array>;
  }): Promise<void> {
    const grant = this.uploads.get(input.capability);
    if (
      grant === undefined ||
      Date.parse(grant.expiresAt) <= Date.now() ||
      grant.expectedContentType !== input.contentType
    ) {
      throw new Error("invalid upload capability");
    }
    if (this.objects.has(grant.objectKey)) {
      throw new Error("object already exists");
    }
    this.objects.set(grant.objectKey, {
      bytes: await readStream(input.body),
      contentType: input.contentType,
    });
  }

  async inspectObject(input: {
    readonly objectKey: ObjectKey;
  }): Promise<{ readonly size: number; readonly contentType: string } | null> {
    const object = this.objects.get(input.objectKey);
    return object === undefined
      ? null
      : { size: object.bytes.byteLength, contentType: object.contentType };
  }

  async prepareDownload(input: {
    readonly objectKey: ObjectKey;
    readonly contentDisposition: string;
    readonly delivery?: DownloadDelivery;
    readonly expiresAt: IsoTimestamp;
  }): Promise<PreparedDownload> {
    this.preparedDownloads.push({
      objectKey: input.objectKey,
      contentDisposition: input.contentDisposition,
      delivery: input.delivery ?? "attachment",
    });
    if (this.downloadKind === "direct") {
      return {
        kind: "direct",
        url: `https://storage.test/download/${input.objectKey}`,
        method: "GET",
        delivery: input.delivery ?? "attachment",
        expiresAt: input.expiresAt,
      };
    }

    const capability =
      this.nextDownloadCapability ?? this.nextCapability("download");
    this.nextDownloadCapability = undefined;
    this.downloads.set(capability, {
      objectKey: input.objectKey,
      delivery: input.delivery ?? "attachment",
      expiresAt: input.expiresAt,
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
    const grant = this.downloads.get(input.capability);
    if (grant === undefined || Date.parse(grant.expiresAt) <= Date.now()) {
      return null;
    }
    const object = this.objects.get(grant.objectKey);
    if (object === undefined) {
      return null;
    }
    const selected = selectRange(object.bytes.byteLength, input.range);
    return {
      body: streamBytes(object.bytes.slice(selected.start, selected.end + 1)),
      size: selected.end - selected.start + 1,
      contentType: object.contentType,
      delivery: grant.delivery,
      contentRange: selected.contentRange,
    };
  }

  async deleteObject(input: { readonly objectKey: ObjectKey }): Promise<void> {
    if (this.failDelete) {
      throw new Error("delete failed");
    }
    this.deletedObjectKeys.push(input.objectKey);
    this.objects.delete(input.objectKey);
  }

  async sealObject(input: { readonly objectKey: ObjectKey }): Promise<void> {
    if (this.failSeal) {
      throw new Error("seal failed");
    }
    this.sealedObjectKeys.push(input.objectKey);
    this.objects.set(input.objectKey, {
      bytes: new Uint8Array(),
      contentType: "application/x-filepack-sealed",
    });
  }

  async createMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly contentType: string;
  }): Promise<{ readonly sessionId: string }> {
    const sessionId = this.nextCapability("multipart-session");
    this.multipartSessions.set(sessionId, {
      objectKey: input.objectKey,
      contentType: input.contentType,
      parts: new Map(),
    });
    return { sessionId };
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
    const session = this.multipartSessions.get(input.sessionId);
    if (session?.objectKey !== input.objectKey) {
      throw new Error("invalid multipart session");
    }
    return input.parts.map((part) => {
      const capability = this.nextCapability("multipart-part");
      this.multipartCapabilities.set(capability, {
        objectKey: input.objectKey,
        sessionId: input.sessionId,
        partNumber: part.partNumber,
        expectedSize: part.expectedSize,
        expiresAt: input.expiresAt,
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
    const grant = this.multipartCapabilities.get(input.capability);
    const session = this.multipartSessions.get(input.sessionId);
    if (
      grant === undefined ||
      session === undefined ||
      grant.objectKey !== input.objectKey ||
      grant.sessionId !== input.sessionId ||
      grant.partNumber !== input.partNumber ||
      session.contentType !== input.contentType ||
      Date.parse(grant.expiresAt) <= Date.now()
    ) {
      throw new Error("invalid multipart capability");
    }
    const bytes = await readStream(input.body);
    if (bytes.byteLength !== grant.expectedSize) {
      throw new Error("invalid multipart part size");
    }
    const etag = `"fake-${input.partNumber}-${bytes.byteLength}"`;
    session.parts.set(input.partNumber, { bytes, etag });
    return { etag };
  }

  async completeMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
    readonly parts: readonly {
      readonly partNumber: number;
      readonly etag: string;
    }[];
  }): Promise<void> {
    const session = this.multipartSessions.get(input.sessionId);
    if (session === undefined) {
      if (this.objects.has(input.objectKey)) {
        return;
      }
      throw new Error("missing multipart session");
    }
    if (
      session.objectKey !== input.objectKey ||
      this.objects.has(input.objectKey)
    ) {
      throw new Error("multipart publication conflict");
    }
    const bodies = input.parts.map((part, index) => {
      const stored = session.parts.get(part.partNumber);
      if (
        part.partNumber !== index + 1 ||
        stored === undefined ||
        stored.etag !== part.etag
      ) {
        throw new Error("invalid multipart receipt");
      }
      return stored.bytes;
    });
    const size = bodies.reduce((total, bytes) => total + bytes.byteLength, 0);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const body of bodies) {
      bytes.set(body, offset);
      offset += body.byteLength;
    }
    this.objects.set(input.objectKey, {
      bytes,
      contentType: session.contentType,
    });
    this.multipartSessions.delete(input.sessionId);
  }

  async abortMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
  }): Promise<void> {
    const session = this.multipartSessions.get(input.sessionId);
    if (session !== undefined && session.objectKey !== input.objectKey) {
      throw new Error("multipart session binding mismatch");
    }
    this.multipartSessions.delete(input.sessionId);
  }

  seedObject(
    objectKey: ObjectKey,
    bytes: Uint8Array,
    contentType: string,
  ): void {
    this.objects.set(objectKey, { bytes, contentType });
  }

  /** Executes a fake direct PUT while enforcing its signed conditions. */
  async executeDirectUpload(
    target: DirectPreparedUpload,
    contentType: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const objectKey = directObjectKey(target.url, "/upload/");
    const headers = Object.fromEntries(
      Object.entries(target.headers).map(([name, value]) => [
        name.toLowerCase(),
        value,
      ]),
    );
    if (
      Date.parse(target.expiresAt) <= Date.now() ||
      headers["content-type"] !== contentType ||
      headers["if-none-match"] !== "*" ||
      this.objects.has(objectKey)
    ) {
      throw new Error("direct upload rejected");
    }
    this.objects.set(objectKey, {
      bytes: await readStream(body),
      contentType,
    });
  }

  /** Executes a fake direct GET against the prepared object binding. */
  async executeDirectDownload(
    target: DirectPreparedDownload,
  ): Promise<DownloadBody | null> {
    if (Date.parse(target.expiresAt) <= Date.now()) {
      return null;
    }
    const objectKey = directObjectKey(target.url, "/download/");
    const object = this.objects.get(objectKey);
    return object === undefined
      ? null
      : {
          body: streamBytes(object.bytes),
          size: object.bytes.byteLength,
          contentType: object.contentType,
          delivery: target.delivery,
        };
  }

  private nextCapability(prefix: string): string {
    this.capabilitySequence += 1;
    return `${prefix}-${this.capabilitySequence}`;
  }
}

interface StoredAttempt {
  attempt: ActiveUploadAttempt;
  status: "active" | TerminalAttemptStatus | "completed";
}

interface CleanupJob {
  readonly objectKey: ObjectKey;
  readonly reason: ObjectCleanupClaim["reason"];
  readonly deleteAfter: IsoTimestamp;
  claimId?: string;
  leaseExpiresAt?: IsoTimestamp;
  sealedAt?: IsoTimestamp;
}

/** Deterministic private FileRecordStore implementation used by M1 contract tests. */
export class FakeFileRecordStore implements FileRecordStore {
  readonly records = new Map<FileId, FileRecord>();
  readonly attempts = new Map<UploadAttemptId, StoredAttempt>();
  readonly cleanupJobs: CleanupJob[] = [];
  failDefer = false;
  private claimSequence = 0;

  async createPending(input: {
    readonly file: PendingFileRecord;
    readonly attempt: ActiveUploadAttempt;
  }): Promise<void> {
    if (
      this.records.has(input.file.id) ||
      this.attempts.has(input.attempt.id) ||
      input.file.id !== input.attempt.fileId ||
      input.file.ownerId !== input.attempt.ownerId
    ) {
      throw new Error("invalid or duplicate pending pair");
    }
    this.records.set(input.file.id, input.file);
    this.attempts.set(input.attempt.id, {
      attempt: input.attempt,
      status: "active",
    });
  }

  async getAttemptForCompletion(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
  }): Promise<AttemptForCompletion> {
    const stored = this.attempts.get(input.attemptId);
    if (stored === undefined || stored.attempt.ownerId !== input.ownerId) {
      return null;
    }
    if (stored.status === "active") {
      return { state: "active", attempt: stored.attempt };
    }
    if (stored.status === "completed") {
      const file = this.records.get(stored.attempt.fileId);
      if (file?.status !== "ready") {
        throw new Error("completed attempt without ready file");
      }
      return { state: "completed", file };
    }
    return {
      state: "terminal",
      status: stored.status,
      cleanup: cleanupTarget(stored.attempt, stored.status),
    };
  }

  async getActiveAttemptForTransfer(input: {
    readonly attemptId: UploadAttemptId;
  }): Promise<ActiveUploadAttempt | null> {
    const stored = this.attempts.get(input.attemptId);
    return stored?.status === "active" ? stored.attempt : null;
  }

  async attachMultipartSession(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
    readonly sessionId: string;
  }): Promise<AttemptForCompletion> {
    const stored = this.attempts.get(input.attemptId);
    if (stored === undefined || stored.attempt.ownerId !== input.ownerId) {
      return null;
    }
    if (stored.status !== "active") {
      return this.getAttemptForCompletion(input);
    }
    if (stored.attempt.transferKind !== "multipart") {
      throw new Error("not multipart");
    }
    if (stored.attempt.multipartSessionId === undefined) {
      stored.attempt = {
        ...stored.attempt,
        multipartSessionId: input.sessionId,
      };
    }
    return { state: "active", attempt: stored.attempt };
  }

  async recordMultipartParts(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
    readonly parts: readonly MultipartPartReceipt[];
  }): Promise<AttemptForCompletion> {
    const stored = this.attempts.get(input.attemptId);
    if (stored === undefined || stored.attempt.ownerId !== input.ownerId) {
      return null;
    }
    if (stored.status !== "active") {
      return this.getAttemptForCompletion(input);
    }
    if (stored.attempt.transferKind !== "multipart") {
      throw new Error("not multipart");
    }
    const receipts = new Map(
      stored.attempt.completedParts.map((part) => [part.partNumber, part.etag]),
    );
    for (const part of input.parts) {
      const existing = receipts.get(part.partNumber);
      if (existing !== undefined && existing !== part.etag) {
        throw new FilepackError("UPLOAD_PART_CONFLICT");
      }
      receipts.set(part.partNumber, part.etag);
    }
    stored.attempt = {
      ...stored.attempt,
      completedParts: [...receipts]
        .sort(([left], [right]) => left - right)
        .map(([partNumber, etag]) => ({ partNumber, etag })),
    };
    return { state: "active", attempt: stored.attempt };
  }

  async completeAttempt(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
    readonly object: {
      readonly objectKey: ObjectKey;
      readonly contentType: string;
      readonly size: number;
    };
    readonly completedAt: IsoTimestamp;
  }): Promise<
    | { readonly state: "completed"; readonly file: ReadyFileRecord }
    | {
        readonly state: "terminal";
        readonly status: TerminalAttemptStatus;
        readonly cleanup: ObjectCleanupTarget;
      }
    | null
  > {
    const stored = this.attempts.get(input.attemptId);
    if (stored === undefined || stored.attempt.ownerId !== input.ownerId) {
      return null;
    }
    if (stored.status === "completed") {
      const existing = this.records.get(stored.attempt.fileId);
      if (existing?.status !== "ready") {
        throw new Error("completed attempt without ready file");
      }
      return { state: "completed", file: existing };
    }
    if (stored.status !== "active") {
      return {
        state: "terminal",
        status: stored.status,
        cleanup: cleanupTarget(stored.attempt, stored.status),
      };
    }
    if (Date.parse(stored.attempt.expiresAt) <= Date.parse(input.completedAt)) {
      this.terminateActive(stored, "expired", input.completedAt);
      return {
        state: "terminal",
        status: "expired",
        cleanup: cleanupTarget(stored.attempt, "expired"),
      };
    }
    if (stored.attempt.objectKey !== input.object.objectKey) {
      throw new Error("object key mismatch");
    }

    const pending = this.records.get(stored.attempt.fileId);
    if (pending?.status !== "pending") {
      throw new Error("active attempt without pending file");
    }
    const ready: ReadyFileRecord = {
      id: pending.id,
      ownerId: pending.ownerId,
      route: pending.route,
      status: "ready",
      name: pending.name,
      contentType: input.object.contentType,
      size: input.object.size,
      routeMetadata: pending.routeMetadata,
      objectKey: input.object.objectKey,
      createdAt: pending.createdAt,
      updatedAt: input.completedAt,
      readyAt: input.completedAt,
    };
    this.records.set(ready.id, ready);
    stored.status = "completed";
    return { state: "completed", file: ready };
  }

  async terminateAttempt(input: {
    readonly attemptId: UploadAttemptId;
    readonly ownerId: string;
    readonly status: TerminalAttemptStatus;
    readonly terminatedAt: IsoTimestamp;
  }): Promise<
    | {
        readonly state: "terminated";
        readonly status: TerminalAttemptStatus;
        readonly cleanup: ObjectCleanupTarget;
      }
    | { readonly state: "completed"; readonly file: ReadyFileRecord }
    | null
  > {
    const stored = this.attempts.get(input.attemptId);
    if (stored === undefined || stored.attempt.ownerId !== input.ownerId) {
      return null;
    }
    if (stored.status === "completed") {
      const file = this.records.get(stored.attempt.fileId);
      if (file?.status !== "ready") {
        throw new Error("completed attempt without ready file");
      }
      return { state: "completed", file };
    }
    if (stored.status !== "active") {
      return {
        state: "terminated",
        status: stored.status,
        cleanup: cleanupTarget(stored.attempt, stored.status),
      };
    }

    this.terminateActive(stored, input.status, input.terminatedAt);
    return {
      state: "terminated",
      status: input.status,
      cleanup: cleanupTarget(stored.attempt, input.status),
    };
  }

  async getReadyFile(input: {
    readonly fileId: FileId;
  }): Promise<ReadyFileRecord | null> {
    const file = this.records.get(input.fileId);
    return file?.status === "ready" ? file : null;
  }

  async listReadyFilesByOwner(input: {
    readonly ownerId: string;
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<ReadyFilePage> {
    return pageReadyFiles(
      [...this.records.values()].filter(
        (file): file is ReadyFileRecord =>
          file.status === "ready" && file.ownerId === input.ownerId,
      ),
      input.cursor,
      input.limit,
    );
  }

  async markReadyFileDeleted(input: {
    readonly fileId: FileId;
    readonly deletedAt: IsoTimestamp;
  }): Promise<{
    readonly file: DeletedFileRecord;
    readonly cleanup: ObjectCleanupTarget;
  } | null> {
    const file = this.records.get(input.fileId);
    if (file?.status === "deleted") {
      const attempt = this.attemptForFile(file.id);
      const cleanup = deletedCleanup(
        file.objectKey,
        attempt.attempt.deleteAfter,
      );
      this.enqueueCleanup(
        cleanup.objectKey,
        cleanup.reason,
        cleanup.deleteAfter,
      );
      return { file, cleanup };
    }
    if (file === undefined) {
      return null;
    }
    if (file.status !== "ready") {
      return null;
    }
    const deleted: DeletedFileRecord = {
      ...file,
      status: "deleted",
      updatedAt: input.deletedAt,
      deletedAt: input.deletedAt,
    };
    this.records.set(file.id, deleted);
    const attempt = this.attemptForFile(file.id);
    this.enqueueCleanup(
      file.objectKey,
      "file_deleted",
      attempt.attempt.deleteAfter,
    );
    return {
      file: deleted,
      cleanup: deletedCleanup(file.objectKey, attempt.attempt.deleteAfter),
    };
  }

  async claimExpiredAttempts(input: {
    readonly now: IsoTimestamp;
    readonly leaseExpiresAt: IsoTimestamp;
    readonly limit: number;
  }): Promise<readonly ObjectCleanupClaim[]> {
    const claims: ObjectCleanupClaim[] = [];
    for (const stored of this.attempts.values()) {
      if (claims.length >= input.limit) {
        break;
      }
      if (
        stored.status === "active" &&
        Date.parse(stored.attempt.expiresAt) <= Date.parse(input.now)
      ) {
        this.terminateActive(stored, "expired", input.now);
        const job = this.cleanupJobs.find(
          ({ objectKey }) => objectKey === stored.attempt.objectKey,
        );
        if (job === undefined) {
          throw new Error("expired attempt without cleanup job");
        }
        claims.push(this.claimJob(job, input.leaseExpiresAt));
      }
    }
    return claims;
  }

  async claimObjectCleanup(input: {
    readonly now: IsoTimestamp;
    readonly leaseExpiresAt: IsoTimestamp;
    readonly limit: number;
  }): Promise<readonly ObjectCleanupClaim[]> {
    const claims: ObjectCleanupClaim[] = [];
    for (const job of this.cleanupJobs) {
      if (claims.length >= input.limit) {
        break;
      }
      if (
        job.claimId !== undefined &&
        job.leaseExpiresAt !== undefined &&
        Date.parse(job.leaseExpiresAt) > Date.parse(input.now)
      ) {
        continue;
      }
      if (
        job.sealedAt !== undefined &&
        Date.parse(job.deleteAfter) > Date.parse(input.now)
      ) {
        continue;
      }
      claims.push(this.claimJob(job, input.leaseExpiresAt));
    }
    return claims;
  }

  async completeObjectCleanup(input: {
    readonly claimId: string;
    readonly completedAt: IsoTimestamp;
  }): Promise<boolean> {
    const index = this.cleanupJobs.findIndex(
      (job) =>
        job.claimId === input.claimId &&
        job.leaseExpiresAt !== undefined &&
        Date.parse(job.leaseExpiresAt) > Date.parse(input.completedAt) &&
        Date.parse(job.deleteAfter) <= Date.parse(input.completedAt),
    );
    if (index < 0) {
      return false;
    }
    this.cleanupJobs.splice(index, 1);
    return true;
  }

  async deferObjectCleanup(input: {
    readonly claimId: string;
    readonly deferredAt: IsoTimestamp;
  }): Promise<boolean> {
    if (this.failDefer) {
      throw new Error("defer failed");
    }
    const job = this.cleanupJobs.find(
      (candidate) =>
        candidate.claimId === input.claimId &&
        candidate.leaseExpiresAt !== undefined &&
        Date.parse(candidate.leaseExpiresAt) > Date.parse(input.deferredAt) &&
        Date.parse(candidate.deleteAfter) > Date.parse(input.deferredAt),
    );
    if (job === undefined) {
      return false;
    }
    job.sealedAt = input.deferredAt;
    delete job.claimId;
    delete job.leaseExpiresAt;
    return true;
  }

  async listReadyFilesForReconciliation(input: {
    readonly cursor?: string;
    readonly limit: number;
  }): Promise<ReadyFilePage> {
    return pageReadyFiles(
      [...this.records.values()].filter(
        (file): file is ReadyFileRecord => file.status === "ready",
      ),
      input.cursor,
      input.limit,
    );
  }

  private terminateActive(
    stored: StoredAttempt,
    status: TerminalAttemptStatus,
    terminatedAt: IsoTimestamp,
  ): void {
    const file = this.records.get(stored.attempt.fileId);
    if (file?.status !== "pending") {
      throw new Error("active attempt without pending file");
    }
    this.records.set(file.id, {
      ...file,
      status,
      updatedAt: terminatedAt,
      terminatedAt,
    });
    stored.status = status;
    const cleanup = cleanupTarget(stored.attempt, status);
    this.enqueueCleanup(cleanup.objectKey, cleanup.reason, cleanup.deleteAfter);
  }

  private attemptForFile(fileId: FileId): StoredAttempt {
    const stored = [...this.attempts.values()].find(
      ({ attempt }) => attempt.fileId === fileId,
    );
    if (stored === undefined) {
      throw new Error("file without upload attempt");
    }
    return stored;
  }

  private claimJob(
    job: CleanupJob,
    leaseExpiresAt: IsoTimestamp,
  ): ObjectCleanupClaim {
    this.claimSequence += 1;
    job.claimId = `claim-${this.claimSequence}`;
    job.leaseExpiresAt = leaseExpiresAt;
    return {
      claimId: job.claimId,
      objectKey: job.objectKey,
      reason: job.reason,
      deleteAfter: job.deleteAfter,
      leaseExpiresAt,
      ...(job.sealedAt === undefined ? {} : { sealedAt: job.sealedAt }),
    };
  }

  private enqueueCleanup(
    objectKey: ObjectKey,
    reason: ObjectCleanupClaim["reason"],
    deleteAfter: IsoTimestamp,
  ): void {
    if (!this.cleanupJobs.some((job) => job.objectKey === objectKey)) {
      this.cleanupJobs.push({ objectKey, reason, deleteAfter });
    }
  }
}

function cleanupTarget(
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

function deletedCleanup(
  objectKey: ObjectKey,
  deleteAfter: IsoTimestamp,
): ObjectCleanupTarget {
  return { objectKey, reason: "file_deleted", deleteAfter };
}

function pageReadyFiles(
  files: readonly ReadyFileRecord[],
  cursor: string | undefined,
  limit: number,
): ReadyFilePage {
  const ordered = [...files].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
  const start =
    cursor === undefined
      ? 0
      : ordered.findIndex((file) => file.id === cursor) + 1;
  const page = ordered.slice(Math.max(start, 0), Math.max(start, 0) + limit);
  const last = page.at(-1);
  const hasMore = Math.max(start, 0) + page.length < ordered.length;
  return {
    files: page,
    ...(hasMore && last !== undefined ? { nextCursor: last.id } : {}),
  };
}

function selectRange(
  total: number,
  range: DownloadRange | undefined,
): {
  readonly start: number;
  readonly end: number;
  readonly contentRange?: {
    readonly start: number;
    readonly end: number;
    readonly total: number;
  };
} {
  if (range === undefined) {
    return { start: 0, end: total - 1 };
  }
  if (total === 0) {
    throw new FilepackError("RANGE_NOT_SATISFIABLE");
  }
  if (range.kind === "suffix") {
    if (range.length <= 0) {
      throw new FilepackError("RANGE_NOT_SATISFIABLE");
    }
    const start = Math.max(total - range.length, 0);
    return {
      start,
      end: total - 1,
      contentRange: { start, end: total - 1, total },
    };
  }
  if (range.start >= total) {
    throw new FilepackError("RANGE_NOT_SATISFIABLE");
  }
  const end = Math.min(range.end ?? total - 1, total - 1);
  if (end < range.start) {
    throw new FilepackError("RANGE_NOT_SATISFIABLE");
  }
  return {
    start: range.start,
    end,
    contentRange: { start: range.start, end, total },
  };
}

/** Creates a Web stream containing one byte array. */
export function streamBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** Reads a Web byte stream into one byte array. */
export async function readStream(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  while (true) {
    const result = await reader.read();
    if (result.done) {
      break;
    }
    chunks.push(result.value);
    size += result.value.byteLength;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function directObjectKey(url: string, marker: string): ObjectKey {
  const markerIndex = url.indexOf(marker);
  if (markerIndex < 0) {
    throw new Error("invalid fake direct target");
  }
  return url.slice(markerIndex + marker.length);
}
