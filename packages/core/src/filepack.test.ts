import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FilepackError } from "./errors.js";
import { createFilepack } from "./filepack.js";
import type { MultipartPartReceipt } from "./domain.js";
import { route } from "./routes.js";
import { UPLOAD_CAPABILITY_HEADER } from "./targets.js";
import {
  FakeFileRecordStore,
  FakeObjectStorage,
  streamBytes,
} from "../test/fakes.js";
import { expectFilepackError } from "../test/helpers.js";

const owner = { id: "owner-1" };
const otherOwner = { id: "owner-2" };
const descriptor = {
  name: "résumé.pdf",
  type: "application/pdf",
  size: 3,
} as const;

function setup(
  input: {
    readonly authorizeUpload?: () => boolean | Promise<boolean>;
    readonly authorizeFile?: Parameters<
      typeof createFilepack
    >[0]["authorizeFile"];
    readonly basePath?: string;
    readonly cleanupSettlementSeconds?: number;
    readonly inlineContentTypes?: readonly string[];
  } = {},
) {
  const storage = new FakeObjectStorage();
  const records = new FakeFileRecordStore();
  const routes = {
    documents: route({
      accepts: ["application/pdf"],
      maxFileSize: 10,
      maxFileCount: 2,
      ...(input.authorizeUpload === undefined
        ? {}
        : { authorizeUpload: input.authorizeUpload }),
    }),
  } as const;
  const api = createFilepack({
    routes,
    storage,
    records,
    ...(input.authorizeFile === undefined
      ? {}
      : { authorizeFile: input.authorizeFile }),
    ...(input.basePath === undefined ? {} : { basePath: input.basePath }),
    ...(input.cleanupSettlementSeconds === undefined
      ? {}
      : { cleanupSettlementSeconds: input.cleanupSettlementSeconds }),
    ...(input.inlineContentTypes === undefined
      ? {}
      : { inlineContentTypes: input.inlineContentTypes }),
  });
  return { api, records, storage };
}

function setupMultipart(
  input: {
    readonly storage?: FakeObjectStorage;
    readonly records?: FakeFileRecordStore;
    readonly multipart?:
      | false
      | {
          readonly thresholdBytes?: number;
          readonly partSizeBytes?: number;
          readonly attemptTtlSeconds?: number;
        };
    readonly maxFileSize?: number;
  } = {},
) {
  const storage = input.storage ?? new FakeObjectStorage();
  const records = input.records ?? new FakeFileRecordStore();
  const api = createFilepack({
    storage,
    records,
    ...(input.multipart === undefined ? {} : { multipart: input.multipart }),
    routes: {
      large: route({
        accepts: ["application/octet-stream"],
        maxFileSize: input.maxFileSize ?? 6 * 1024 * 1024,
        maxFileCount: 1,
      }),
    },
  });
  return { api, records, storage };
}

async function createLargePlan(
  fixture: ReturnType<typeof setupMultipart>,
  size: number,
) {
  const [plan] = await fixture.api.createUploadPlans({
    actor: owner,
    route: "large",
    routeInput: undefined,
    files: [{ name: "large.bin", type: "application/octet-stream", size }],
  });
  if (plan === undefined) {
    throw new Error("expected upload plan");
  }
  return plan;
}

async function prepareAndRecordOnlyMultipartPart(
  fixture: ReturnType<typeof setupMultipart>,
  plan: Awaited<ReturnType<typeof createLargePlan>>,
) {
  const prepared = await fixture.api.prepareUploadParts({
    actor: owner,
    attemptId: plan.attemptId,
    partNumbers: [1],
  });
  const attempt = fixture.records.attempts.get(plan.attemptId)?.attempt;
  const target = prepared.targets[0];
  const capability = target?.headers[UPLOAD_CAPABILITY_HEADER];
  if (
    attempt?.transferKind !== "multipart" ||
    attempt.multipartSessionId === undefined ||
    target === undefined ||
    capability === undefined
  ) {
    throw new Error("expected multipart transfer state");
  }
  const receipt = await fixture.storage.writeMultipartPart({
    capability,
    objectKey: attempt.objectKey,
    sessionId: attempt.multipartSessionId,
    partNumber: 1,
    contentType: attempt.expectedContentType,
    body: streamBytes(new Uint8Array(2)),
  });
  await fixture.api.recordUploadParts({
    actor: owner,
    attemptId: plan.attemptId,
    parts: [{ partNumber: 1, etag: receipt.etag }],
  });
  return attempt;
}

async function planAndWrite(fixture: ReturnType<typeof setup>, actor = owner) {
  const [plan] = await fixture.api.createUploadPlans({
    actor,
    route: "documents",
    routeInput: undefined,
    files: [descriptor],
  });
  if (plan === undefined) {
    throw new Error("expected upload plan");
  }
  if (plan.target.kind !== "single") {
    throw new Error("expected single upload target");
  }
  const capability = plan.target.headers[UPLOAD_CAPABILITY_HEADER];
  if (capability === undefined) {
    throw new Error("expected local upload capability");
  }
  await fixture.storage.writeObject({
    capability,
    contentType: descriptor.type,
    body: streamBytes(new Uint8Array([1, 2, 3])),
  });
  return plan;
}

describe("Filepack lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs the pending, verified ready, listed, downloaded, and deleted flow", async () => {
    const fixture = setup({ basePath: "/custom/filepack/" });
    const plan = await planAndWrite(fixture);

    expect(plan.fileId).toMatch(/^[a-f0-9]{48}$/);
    expect(plan.attemptId).toMatch(/^[a-f0-9]{48}$/);
    expect(plan.target).toMatchObject({
      url: `/custom/filepack/uploads/${plan.attemptId}/content`,
      method: "PUT",
    });
    const first = await fixture.api.completeUpload({
      actor: owner,
      attemptId: plan.attemptId,
    });
    const retry = await fixture.api.completeUpload({
      actor: owner,
      attemptId: plan.attemptId,
    });
    expect(retry).toEqual(first);
    expect(first).toMatchObject({
      id: plan.fileId,
      route: "documents",
      name: descriptor.name,
      contentType: descriptor.type,
      size: descriptor.size,
      routeMetadata: null,
    });
    expect(first).not.toHaveProperty("ownerId");
    expect(first).not.toHaveProperty("objectKey");

    await expect(
      fixture.api.getFile({ actor: owner, fileId: plan.fileId }),
    ).resolves.toEqual(first);
    await expect(fixture.api.listFiles({ actor: owner })).resolves.toEqual({
      files: [first],
      nextCursor: undefined,
    });
    await expect(fixture.api.listFiles({ actor: otherOwner })).resolves.toEqual(
      { files: [], nextCursor: undefined },
    );

    const download = await fixture.api.prepareFileDownload({
      actor: owner,
      fileId: plan.fileId,
    });
    expect(download.url).toMatch(
      /^\/custom\/filepack\/downloads\/v1\.download-/,
    );
    expect(fixture.storage.preparedDownloads[0]?.contentDisposition).toMatch(
      /^attachment;/,
    );

    await expect(
      fixture.api.deleteFile({ actor: owner, fileId: plan.fileId }),
    ).resolves.toEqual({ status: "deleted" });
    await expect(
      fixture.api.deleteFile({ actor: owner, fileId: plan.fileId }),
    ).resolves.toEqual({ status: "deleted" });
    await expect(
      fixture.api.getFile({ actor: owner, fileId: plan.fileId }),
    ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
    expect(fixture.storage.objects.size).toBe(1);
    expect([...fixture.storage.objects.values()][0]?.bytes).toHaveLength(0);
    expect(fixture.records.cleanupJobs).toHaveLength(1);

    await expect(fixture.api.runObjectCleanup()).resolves.toEqual({
      claimed: 1,
      sealed: 1,
      deferred: 1,
      deleted: 0,
      failed: 0,
    });
    vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000 + 16 * 60 * 1000);
    await expect(fixture.api.runObjectCleanup()).resolves.toEqual({
      claimed: 1,
      sealed: 0,
      deferred: 0,
      deleted: 1,
      failed: 0,
    });
    expect(fixture.records.cleanupJobs).toHaveLength(0);
  });

  it("authorizes uploads before creating records or storage targets", async () => {
    const fixture = setup({ authorizeUpload: () => false });

    await expectFilepackError(
      fixture.api.createUploadPlans({
        actor: owner,
        route: "documents",
        routeInput: undefined,
        files: [descriptor],
      }),
      "FORBIDDEN",
    );
    expect(fixture.records.records.size).toBe(0);
    expect(fixture.records.attempts.size).toBe(0);
  });

  it("canonicalizes case-insensitive MIME values before auth, storage, and completion", async () => {
    const storage = new FakeObjectStorage();
    const records = new FakeFileRecordStore();
    let authorizedType: string | undefined;
    const api = createFilepack({
      storage,
      records,
      routes: {
        images: route({
          accepts: ["ImAgE/*"],
          maxFileSize: 10,
          maxFileCount: 1,
          authorizeUpload({ files }) {
            authorizedType = files[0]?.type;
            return true;
          },
        }),
      },
    });
    const [plan] = await api.createUploadPlans({
      actor: owner,
      route: "images",
      routeInput: undefined,
      files: [{ name: "scan.png", type: "IMAGE/PNG", size: 3 }],
    });
    if (plan === undefined) {
      throw new Error("expected upload plan");
    }
    if (plan.target.kind !== "single") {
      throw new Error("expected single upload target");
    }
    const capability = plan.target.headers[UPLOAD_CAPABILITY_HEADER];
    if (capability === undefined) {
      throw new Error("expected upload capability");
    }
    await storage.writeObject({
      capability,
      contentType: "image/png",
      body: streamBytes(new Uint8Array([1, 2, 3])),
    });

    expect(authorizedType).toBe("image/png");
    await expect(
      api.completeUpload({ actor: owner, attemptId: plan.attemptId }),
    ).resolves.toMatchObject({ contentType: "image/png" });
  });

  it("keeps attachment default and permits configured safe inline media", async () => {
    const storage = new FakeObjectStorage();
    const records = new FakeFileRecordStore();
    const api = createFilepack({
      storage,
      records,
      inlineContentTypes: ["image/png"],
      routes: {
        images: route({
          accepts: ["image/png"],
          maxFileSize: 10,
          maxFileCount: 1,
        }),
      },
    });
    const [plan] = await api.createUploadPlans({
      actor: owner,
      route: "images",
      routeInput: undefined,
      files: [{ name: "image.png", type: "image/png", size: 3 }],
    });
    if (plan === undefined || plan.target.kind !== "single") {
      throw new Error("expected single image plan");
    }
    const capability = plan.target.headers[UPLOAD_CAPABILITY_HEADER];
    if (capability === undefined) {
      throw new Error("expected upload capability");
    }
    await storage.writeObject({
      capability,
      contentType: "image/png",
      body: streamBytes(new Uint8Array([1, 2, 3])),
    });
    const file = await api.completeUpload({
      actor: owner,
      attemptId: plan.attemptId,
    });

    await expect(
      api.prepareFileDownload({ actor: owner, fileId: file.id }),
    ).resolves.toMatchObject({ delivery: "attachment" });
    await expect(
      api.prepareFileDownload({
        actor: owner,
        fileId: file.id,
        delivery: "inline",
      }),
    ).resolves.toMatchObject({ delivery: "inline" });
    expect(storage.preparedDownloads.at(-1)?.contentDisposition).toMatch(
      /^inline;/,
    );
  });

  it.each([
    "image/svg+xml",
    "text/html",
    "application/pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/x-msdownload",
  ])("rejects unsafe inline MIME configuration: %s", async (contentType) => {
    await expectFilepackError(
      () =>
        createFilepack({
          storage: new FakeObjectStorage(),
          records: new FakeFileRecordStore(),
          inlineContentTypes: [contentType],
          routes: {
            files: route({
              accepts: [contentType],
              maxFileSize: 1,
              maxFileCount: 1,
            }),
          },
        }),
      "INVALID_CONFIGURATION",
    );
  });

  it("rejects inline delivery for unconfigured file types", async () => {
    const fixture = setup();
    const plan = await planAndWrite(fixture);
    const file = await fixture.api.completeUpload({
      actor: owner,
      attemptId: plan.attemptId,
    });

    await expectFilepackError(
      fixture.api.prepareFileDownload({
        actor: owner,
        fileId: file.id,
        delivery: "inline",
      }),
      "FILE_TYPE_NOT_ALLOWED",
    );
  });

  it("prevents wrong-owner completion and owner-default file access", async () => {
    const fixture = setup();
    const plan = await planAndWrite(fixture);

    await expectFilepackError(
      fixture.api.completeUpload({
        actor: otherOwner,
        attemptId: plan.attemptId,
      }),
      "UPLOAD_ATTEMPT_NOT_FOUND",
    );
    const file = await fixture.api.completeUpload({
      actor: owner,
      attemptId: plan.attemptId,
    });
    await expectFilepackError(
      fixture.api.getFile({ actor: otherOwner, fileId: file.id }),
      "FORBIDDEN",
    );
    await expectFilepackError(
      fixture.api.prepareFileDownload({
        actor: otherOwner,
        fileId: file.id,
      }),
      "FORBIDDEN",
    );
    await expectFilepackError(
      fixture.api.deleteFile({ actor: otherOwner, fileId: file.id }),
      "FORBIDDEN",
    );
  });

  it("allows explicit per-action file authorization", async () => {
    const fixture = setup({
      authorizeFile: ({ actor, action }) =>
        actor.id === "collaborator" && action === "download",
    });
    const plan = await planAndWrite(fixture);
    await fixture.api.completeUpload({
      actor: owner,
      attemptId: plan.attemptId,
    });

    await expect(
      fixture.api.prepareFileDownload({
        actor: { id: "collaborator" },
        fileId: plan.fileId,
      }),
    ).resolves.toHaveProperty("url");
    await expectFilepackError(
      fixture.api.getFile({
        actor: { id: "collaborator" },
        fileId: plan.fileId,
      }),
      "FORBIDDEN",
    );
  });

  it("keeps an absent object retryable while the attempt is active", async () => {
    const fixture = setup();
    const [plan] = await fixture.api.createUploadPlans({
      actor: owner,
      route: "documents",
      routeInput: undefined,
      files: [descriptor],
    });
    if (plan === undefined) {
      throw new Error("expected upload plan");
    }
    if (plan.target.kind !== "single") {
      throw new Error("expected single upload target");
    }

    const error = await expectFilepackError(
      fixture.api.completeUpload({
        actor: owner,
        attemptId: plan.attemptId,
      }),
      "OBJECT_NOT_READY",
    );
    expect(error.retryable).toBe(true);
    await expect(
      fixture.records.getActiveAttemptForTransfer({
        attemptId: plan.attemptId,
      }),
    ).resolves.not.toBeNull();
  });

  it("terminally fails mismatched objects and cleans possible bytes", async () => {
    const fixture = setup();
    const [plan] = await fixture.api.createUploadPlans({
      actor: owner,
      route: "documents",
      routeInput: undefined,
      files: [descriptor],
    });
    if (plan === undefined) {
      throw new Error("expected upload plan");
    }
    if (plan.target.kind !== "single") {
      throw new Error("expected single upload target");
    }
    const attempt = fixture.records.attempts.get(plan.attemptId)?.attempt;
    if (attempt === undefined) {
      throw new Error("expected active attempt");
    }
    fixture.storage.seedObject(
      attempt.objectKey,
      new Uint8Array([1, 2]),
      descriptor.type,
    );

    await expectFilepackError(
      fixture.api.completeUpload({
        actor: owner,
        attemptId: plan.attemptId,
      }),
      "OBJECT_MISMATCH",
    );
    await expectFilepackError(
      fixture.api.completeUpload({
        actor: owner,
        attemptId: plan.attemptId,
      }),
      "UPLOAD_ATTEMPT_FAILED",
    );
    await expect(fixture.api.runObjectCleanup()).resolves.toEqual({
      claimed: 1,
      sealed: 1,
      deferred: 1,
      deleted: 0,
      failed: 0,
    });
    vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000 + 16 * 60 * 1000);
    await expect(fixture.api.runObjectCleanup()).resolves.toEqual({
      claimed: 1,
      sealed: 0,
      deferred: 0,
      deleted: 1,
      failed: 0,
    });
    expect(fixture.storage.objects.size).toBe(0);
  });

  it("makes abort retry-safe and rejects abort after completion", async () => {
    const fixture = setup();
    const [aborted] = await fixture.api.createUploadPlans({
      actor: owner,
      route: "documents",
      routeInput: undefined,
      files: [descriptor],
    });
    if (aborted === undefined) {
      throw new Error("expected upload plan");
    }
    await expect(
      fixture.api.abortUpload({ actor: owner, attemptId: aborted.attemptId }),
    ).resolves.toEqual({ status: "aborted" });
    await expect(
      fixture.api.abortUpload({ actor: owner, attemptId: aborted.attemptId }),
    ).resolves.toEqual({ status: "aborted" });

    const completed = await planAndWrite(fixture);
    await fixture.api.completeUpload({
      actor: owner,
      attemptId: completed.attemptId,
    });
    await expectFilepackError(
      fixture.api.abortUpload({
        actor: owner,
        attemptId: completed.attemptId,
      }),
      "UPLOAD_CONFLICT",
    );
  });

  it("blocks late upload replay and recovers seal, defer, and delete failures", async () => {
    const fixture = setup({ cleanupSettlementSeconds: 0 });
    const [plan] = await fixture.api.createUploadPlans({
      actor: owner,
      route: "documents",
      routeInput: undefined,
      files: [descriptor],
    });
    if (plan === undefined) {
      throw new Error("expected upload plan");
    }
    if (plan.target.kind !== "single") {
      throw new Error("expected single upload target");
    }
    const attempt = fixture.records.attempts.get(plan.attemptId)?.attempt;
    const capability = plan.target.headers[UPLOAD_CAPABILITY_HEADER];
    if (attempt === undefined || capability === undefined) {
      throw new Error("expected active handler upload");
    }
    expect(attempt.deleteAfter).toBe("2026-01-01T00:15:00.000Z");

    fixture.storage.failSeal = true;
    await expectFilepackError(
      fixture.api.abortUpload({ actor: owner, attemptId: plan.attemptId }),
      "STORAGE_UNAVAILABLE",
    );
    fixture.storage.failSeal = false;
    await expect(
      fixture.api.abortUpload({ actor: owner, attemptId: plan.attemptId }),
    ).resolves.toEqual({ status: "aborted" });
    await expect(
      fixture.storage.writeObject({
        capability,
        contentType: descriptor.type,
        body: streamBytes(new Uint8Array([1, 2, 3])),
      }),
    ).rejects.toThrow("object already exists");
    expect(fixture.storage.objects.get(attempt.objectKey)?.bytes).toHaveLength(
      0,
    );

    fixture.records.failDefer = true;
    await expect(fixture.api.runObjectCleanup()).resolves.toEqual({
      claimed: 1,
      sealed: 1,
      deferred: 0,
      deleted: 0,
      failed: 1,
    });
    fixture.records.failDefer = false;
    vi.advanceTimersByTime(61_000);
    await expect(fixture.api.runObjectCleanup()).resolves.toEqual({
      claimed: 1,
      sealed: 1,
      deferred: 1,
      deleted: 0,
      failed: 0,
    });

    vi.advanceTimersByTime(15 * 60 * 1000);
    fixture.storage.failDelete = true;
    await expect(fixture.api.runObjectCleanup()).resolves.toEqual({
      claimed: 1,
      sealed: 0,
      deferred: 0,
      deleted: 0,
      failed: 1,
    });
    fixture.storage.failDelete = false;
    vi.advanceTimersByTime(61_000);
    await expect(fixture.api.runObjectCleanup()).resolves.toEqual({
      claimed: 1,
      sealed: 0,
      deferred: 0,
      deleted: 1,
      failed: 0,
    });
    expect(fixture.storage.objects.has(attempt.objectKey)).toBe(false);
  });

  it("does not defer cleanup after sealing outlives its lease", async () => {
    const fixture = setup();
    const [plan] = await fixture.api.createUploadPlans({
      actor: owner,
      route: "documents",
      routeInput: undefined,
      files: [descriptor],
    });
    if (plan === undefined) {
      throw new Error("expected upload plan");
    }
    fixture.storage.failSeal = true;
    await expectFilepackError(
      fixture.api.abortUpload({ actor: owner, attemptId: plan.attemptId }),
      "STORAGE_UNAVAILABLE",
    );
    fixture.storage.failSeal = false;
    const seal = fixture.storage.sealObject.bind(fixture.storage);
    vi.spyOn(fixture.storage, "sealObject").mockImplementation(
      async (input) => {
        vi.advanceTimersByTime(61_000);
        await seal(input);
      },
    );

    await expect(fixture.api.runObjectCleanup()).resolves.toEqual({
      claimed: 1,
      sealed: 1,
      deferred: 0,
      deleted: 0,
      failed: 1,
    });
  });

  it("deletes an immediate terminal marker after settlement", async () => {
    const fixture = setup({ cleanupSettlementSeconds: 0 });
    const plan = await planAndWrite(fixture);
    await fixture.api.completeUpload({
      actor: owner,
      attemptId: plan.attemptId,
    });
    const attempt = fixture.records.attempts.get(plan.attemptId)?.attempt;
    if (attempt === undefined) {
      throw new Error("expected completed attempt");
    }
    vi.advanceTimersByTime(16 * 60 * 1000);

    await expect(
      fixture.api.deleteFile({ actor: owner, fileId: plan.fileId }),
    ).resolves.toEqual({ status: "deleted" });
    expect(fixture.storage.objects.has(attempt.objectKey)).toBe(false);
    expect(fixture.records.cleanupJobs).toHaveLength(1);
  });

  it("reaps expiry, recovers cleanup leases, and retries failed deletes", async () => {
    const fixture = setup();
    const [plan] = await fixture.api.createUploadPlans({
      actor: owner,
      route: "documents",
      routeInput: undefined,
      files: [descriptor],
    });
    if (plan === undefined) {
      throw new Error("expected upload plan");
    }
    const attempt = fixture.records.attempts.get(plan.attemptId)?.attempt;
    if (attempt === undefined) {
      throw new Error("expected active attempt");
    }
    fixture.storage.seedObject(
      attempt.objectKey,
      new Uint8Array([1, 2, 3]),
      descriptor.type,
    );
    vi.advanceTimersByTime(16 * 60 * 1000);

    await expect(fixture.api.reapExpiredUploads()).resolves.toEqual({
      expired: 1,
    });
    expect(fixture.storage.objects.get(attempt.objectKey)?.bytes).toHaveLength(
      0,
    );
    vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000);
    fixture.storage.failDelete = true;
    await expect(
      fixture.api.runObjectCleanup({ leaseSeconds: 1 }),
    ).resolves.toEqual({
      claimed: 1,
      sealed: 0,
      deferred: 0,
      deleted: 0,
      failed: 1,
    });
    fixture.storage.failDelete = false;
    await expect(fixture.api.runObjectCleanup()).resolves.toEqual({
      claimed: 0,
      sealed: 0,
      deferred: 0,
      deleted: 0,
      failed: 0,
    });
    vi.advanceTimersByTime(2_000);
    await expect(fixture.api.runObjectCleanup()).resolves.toEqual({
      claimed: 1,
      sealed: 0,
      deferred: 0,
      deleted: 1,
      failed: 0,
    });
  });

  it("rolls back pending attempts when target preparation fails", async () => {
    const fixture = setup();
    fixture.storage.failPrepareUpload = true;

    const error = await expectFilepackError(
      fixture.api.createUploadPlans({
        actor: owner,
        route: "documents",
        routeInput: undefined,
        files: [descriptor],
      }),
      "STORAGE_UNAVAILABLE",
    );
    expect(error.retryable).toBe(true);
    expect([...fixture.records.attempts.values()]).toEqual([
      expect.objectContaining({ status: "failed" }),
    ]);
    expect(fixture.records.cleanupJobs).toHaveLength(1);
  });

  it("detects missing objects through maintenance-only reconciliation", async () => {
    const fixture = setup();
    const first = await planAndWrite(fixture);
    const second = await planAndWrite(fixture, otherOwner);
    await fixture.api.completeUpload({
      actor: owner,
      attemptId: first.attemptId,
    });
    await fixture.api.completeUpload({
      actor: otherOwner,
      attemptId: second.attemptId,
    });
    const missingAttempt = fixture.records.attempts.get(
      second.attemptId,
    )?.attempt;
    if (missingAttempt === undefined) {
      throw new Error("expected completed attempt");
    }
    fixture.storage.objects.delete(missingAttempt.objectKey);

    await expect(fixture.api.reconcileReadyFiles()).resolves.toEqual({
      checked: 2,
      missingFileIds: [second.fileId],
      nextCursor: undefined,
    });
  });

  it("retries sealing after deletion was durably tombstoned", async () => {
    const fixture = setup();
    const plan = await planAndWrite(fixture);
    await fixture.api.completeUpload({
      actor: owner,
      attemptId: plan.attemptId,
    });
    fixture.storage.failSeal = true;

    await expectFilepackError(
      fixture.api.deleteFile({ actor: owner, fileId: plan.fileId }),
      "STORAGE_UNAVAILABLE",
    );
    expect(fixture.records.cleanupJobs).toHaveLength(1);
    await expect(
      fixture.api.getFile({ actor: owner, fileId: plan.fileId }),
    ).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
    fixture.storage.failSeal = false;
    await expect(
      fixture.api.deleteFile({ actor: owner, fileId: plan.fileId }),
    ).resolves.toEqual({ status: "deleted" });
    expect(
      fixture.storage.objects.get(
        fixture.records.cleanupJobs[0]?.objectKey ?? "missing",
      )?.bytes,
    ).toHaveLength(0);
  });

  it("does not reveal whether an unknown file exists during delete", async () => {
    const fixture = setup();
    await expect(
      fixture.api.deleteFile({ actor: owner, fileId: "unknown" }),
    ).resolves.toEqual({ status: "deleted" });
  });

  it("selects multipart at the threshold and keeps smaller files on single PUT", async () => {
    const threshold = 5 * 1024 * 1024;
    const below = setupMultipart({
      multipart: { thresholdBytes: threshold },
      maxFileSize: threshold,
    });
    const at = setupMultipart({
      multipart: { thresholdBytes: threshold },
      maxFileSize: threshold,
    });

    expect((await createLargePlan(below, threshold - 1)).target.kind).toBe(
      "single",
    );
    expect((await createLargePlan(at, threshold)).target.kind).toBe(
      "multipart",
    );
  });

  it("falls back to single PUT when multipart is disabled or unavailable", async () => {
    const disabled = setupMultipart({
      multipart: false,
      maxFileSize: 6 * 1024 * 1024,
    });
    const unavailableStorage = new FakeObjectStorage();
    Object.defineProperty(unavailableStorage, "multipart", {
      value: undefined,
    });
    const unavailable = setupMultipart({
      storage: unavailableStorage,
      multipart: { thresholdBytes: 1 },
      maxFileSize: 6 * 1024 * 1024,
    });

    expect((await createLargePlan(disabled, 6 * 1024 * 1024)).target.kind).toBe(
      "single",
    );
    expect(
      (await createLargePlan(unavailable, 6 * 1024 * 1024)).target.kind,
    ).toBe("single");
  });

  it("expands effective part size without exceeding maximum geometry", async () => {
    const maxSize = 5 * 1024 * 1024 * 1024 * 1024;
    const fixture = setupMultipart({
      multipart: { thresholdBytes: 1, partSizeBytes: 5 * 1024 * 1024 },
      maxFileSize: maxSize,
    });
    const plan = await createLargePlan(fixture, maxSize);
    if (plan.target.kind !== "multipart") {
      throw new Error("expected multipart plan");
    }
    expect(plan.target.partCount).toBe(10_000);
    expect(plan.target.partSize).toBe(Math.ceil(maxSize / 10_000));
    expect(plan.target.partSize).toBeLessThanOrEqual(5 * 1024 * 1024 * 1024);

    const overflow = setupMultipart({
      multipart: { thresholdBytes: 1 },
      maxFileSize: maxSize + 1,
    });
    await expectFilepackError(
      createLargePlan(overflow, maxSize + 1),
      "FILE_TOO_LARGE",
    );
  });

  it("rejects invalid and already-completed multipart prepare batches", async () => {
    const fixture = setupMultipart({ multipart: { thresholdBytes: 1 } });
    const plan = await createLargePlan(fixture, 2);
    const invalidBatches = [
      [],
      [0],
      [2],
      [10_001],
      [1, 1],
      Array.from({ length: 17 }, () => 1),
    ] as const;
    for (const partNumbers of invalidBatches) {
      await expectFilepackError(
        fixture.api.prepareUploadParts({
          actor: owner,
          attemptId: plan.attemptId,
          partNumbers,
        }),
        "UPLOAD_PART_INVALID",
      );
    }

    const prepared = await fixture.api.prepareUploadParts({
      actor: owner,
      attemptId: plan.attemptId,
      partNumbers: [1],
    });
    const attempt = fixture.records.attempts.get(plan.attemptId)?.attempt;
    const target = prepared.targets[0];
    const capability = target?.headers[UPLOAD_CAPABILITY_HEADER];
    if (
      attempt?.transferKind !== "multipart" ||
      attempt.multipartSessionId === undefined ||
      target === undefined ||
      capability === undefined
    ) {
      throw new Error("expected multipart transfer state");
    }
    const receipt = await fixture.storage.multipart.writeMultipartPart({
      capability,
      objectKey: attempt.objectKey,
      sessionId: attempt.multipartSessionId,
      partNumber: 1,
      contentType: attempt.expectedContentType,
      body: streamBytes(new Uint8Array(2)),
    });
    await fixture.api.recordUploadParts({
      actor: owner,
      attemptId: plan.attemptId,
      parts: [{ partNumber: 1, etag: receipt.etag }],
    });
    await expectFilepackError(
      fixture.api.prepareUploadParts({
        actor: owner,
        attemptId: plan.attemptId,
        partNumbers: [1],
      }),
      "UPLOAD_PART_INVALID",
    );
  });

  it("returns safe owner-scoped status and rejects incomplete completion", async () => {
    const fixture = setupMultipart({ multipart: { thresholdBytes: 1 } });
    const plan = await createLargePlan(fixture, 2);
    await fixture.api.prepareUploadParts({
      actor: owner,
      attemptId: plan.attemptId,
      partNumbers: [1],
    });

    const status = await fixture.api.getUploadStatus({
      actor: owner,
      attemptId: plan.attemptId,
    });
    expect(status).toMatchObject({
      state: "active",
      transfer: { kind: "multipart", completedPartNumbers: [] },
    });
    expect(status).not.toHaveProperty("objectKey");
    expect(status).not.toHaveProperty("multipartSessionId");
    expect(JSON.stringify(status)).not.toContain("multipart-session");
    await expectFilepackError(
      fixture.api.getUploadStatus({
        actor: otherOwner,
        attemptId: plan.attemptId,
      }),
      "UPLOAD_ATTEMPT_NOT_FOUND",
    );
    await expectFilepackError(
      fixture.api.completeUpload({
        actor: owner,
        attemptId: plan.attemptId,
      }),
      "OBJECT_NOT_READY",
    );
  });

  it("aborts the losing provider session in an attachment race", async () => {
    const storage = new FakeObjectStorage();
    const records = new FakeFileRecordStore();
    const fixture = setupMultipart({
      storage,
      records,
      multipart: { thresholdBytes: 1 },
    });
    const originalAttach = records.attachMultipartSession.bind(records);
    const originalAbort = storage.abortMultipartUpload.bind(storage);
    const aborted: string[] = [];
    let winnerSessionId: string | undefined;
    records.attachMultipartSession = async (input) => {
      if (winnerSessionId === undefined) {
        const attempt = records.attempts.get(input.attemptId)?.attempt;
        if (attempt === undefined) {
          throw new Error("expected active attempt");
        }
        const winner = await storage.createMultipartUpload({
          objectKey: attempt.objectKey,
          contentType: attempt.expectedContentType,
        });
        winnerSessionId = winner.sessionId;
        await originalAttach({ ...input, sessionId: winner.sessionId });
      }
      return originalAttach(input);
    };
    storage.abortMultipartUpload = async (input) => {
      aborted.push(input.sessionId);
      await originalAbort(input);
    };

    const plan = await createLargePlan(fixture, 2);
    await expect(
      fixture.api.prepareUploadParts({
        actor: owner,
        attemptId: plan.attemptId,
        partNumbers: [1],
      }),
    ).resolves.toMatchObject({ targets: [{ partNumber: 1 }] });
    expect(aborted).toHaveLength(1);
    expect(aborted[0]).not.toBe(winnerSessionId);
  });

  it("aborts multipart authority and seals after verification failure", async () => {
    const storage = new FakeObjectStorage();
    const fixture = setupMultipart({
      storage,
      multipart: { thresholdBytes: 1 },
    });
    const originalComplete = storage.completeMultipartUpload.bind(storage);
    const originalAbort = storage.abortMultipartUpload.bind(storage);
    const aborted: string[] = [];
    storage.completeMultipartUpload = async (input) => {
      await originalComplete(input);
      storage.seedObject(
        input.objectKey,
        new Uint8Array([9]),
        "application/octet-stream",
      );
    };
    storage.abortMultipartUpload = async (input) => {
      aborted.push(input.sessionId);
      await originalAbort(input);
    };
    const plan = await createLargePlan(fixture, 2);
    const prepared = await fixture.api.prepareUploadParts({
      actor: owner,
      attemptId: plan.attemptId,
      partNumbers: [1],
    });
    const attempt = fixture.records.attempts.get(plan.attemptId)?.attempt;
    const target = prepared.targets[0];
    const capability = target?.headers[UPLOAD_CAPABILITY_HEADER];
    if (
      attempt?.transferKind !== "multipart" ||
      attempt.multipartSessionId === undefined ||
      target === undefined ||
      capability === undefined
    ) {
      throw new Error("expected multipart transfer state");
    }
    const receipt = await storage.writeMultipartPart({
      capability,
      objectKey: attempt.objectKey,
      sessionId: attempt.multipartSessionId,
      partNumber: 1,
      contentType: attempt.expectedContentType,
      body: streamBytes(new Uint8Array(2)),
    });
    await fixture.api.recordUploadParts({
      actor: owner,
      attemptId: plan.attemptId,
      parts: [{ partNumber: 1, etag: receipt.etag }],
    });

    await expectFilepackError(
      fixture.api.completeUpload({ actor: owner, attemptId: plan.attemptId }),
      "OBJECT_MISMATCH",
    );
    expect(aborted).toContain(attempt.multipartSessionId);
    expect(storage.sealedObjectKeys).toContain(attempt.objectKey);
  });

  it("makes a terminal multipart publication conflict durable", async () => {
    const storage = new FakeObjectStorage();
    const fixture = setupMultipart({
      storage,
      multipart: { thresholdBytes: 1 },
    });
    const originalAbort = storage.abortMultipartUpload.bind(storage);
    const aborted: string[] = [];
    let completionCalls = 0;
    storage.completeMultipartUpload = async () => {
      completionCalls += 1;
      throw new FilepackError("UPLOAD_ATTEMPT_FAILED");
    };
    storage.abortMultipartUpload = async (input) => {
      aborted.push(input.sessionId);
      await originalAbort(input);
    };
    const plan = await createLargePlan(fixture, 2);
    const prepared = await fixture.api.prepareUploadParts({
      actor: owner,
      attemptId: plan.attemptId,
      partNumbers: [1],
    });
    const attempt = fixture.records.attempts.get(plan.attemptId)?.attempt;
    const target = prepared.targets[0];
    const capability = target?.headers[UPLOAD_CAPABILITY_HEADER];
    if (
      attempt?.transferKind !== "multipart" ||
      attempt.multipartSessionId === undefined ||
      target === undefined ||
      capability === undefined
    ) {
      throw new Error("expected multipart transfer state");
    }
    expect(
      await storage.inspectObject({ objectKey: attempt.objectKey }),
    ).toBeNull();
    const receipt = await storage.writeMultipartPart({
      capability,
      objectKey: attempt.objectKey,
      sessionId: attempt.multipartSessionId,
      partNumber: 1,
      contentType: attempt.expectedContentType,
      body: streamBytes(new Uint8Array(2)),
    });
    await fixture.api.recordUploadParts({
      actor: owner,
      attemptId: plan.attemptId,
      parts: [{ partNumber: 1, etag: receipt.etag }],
    });

    await expect(
      fixture.api.completeUpload({ actor: owner, attemptId: plan.attemptId }),
    ).rejects.toMatchObject({
      code: "UPLOAD_ATTEMPT_FAILED",
      retryable: false,
    });
    await expect(
      fixture.api.getUploadStatus({
        actor: owner,
        attemptId: plan.attemptId,
      }),
    ).resolves.toEqual({ state: "terminal", status: "failed" });
    await expect(
      fixture.api.completeUpload({ actor: owner, attemptId: plan.attemptId }),
    ).rejects.toMatchObject({
      code: "UPLOAD_ATTEMPT_FAILED",
      retryable: false,
    });
    expect(completionCalls).toBe(1);
    expect(aborted).toContain(attempt.multipartSessionId);
    expect(storage.sealedObjectKeys).toContain(attempt.objectKey);
  });

  it("fails a multipart attempt when completion returns without an object", async () => {
    const storage = new FakeObjectStorage();
    const fixture = setupMultipart({
      storage,
      multipart: { thresholdBytes: 1 },
    });
    const originalAbort = storage.abortMultipartUpload.bind(storage);
    const aborted: string[] = [];
    let completionCalls = 0;
    storage.completeMultipartUpload = async () => {
      completionCalls += 1;
    };
    storage.abortMultipartUpload = async (input) => {
      aborted.push(input.sessionId);
      await originalAbort(input);
    };
    const plan = await createLargePlan(fixture, 2);
    const attempt = await prepareAndRecordOnlyMultipartPart(fixture, plan);

    await expect(
      fixture.api.completeUpload({ actor: owner, attemptId: plan.attemptId }),
    ).rejects.toMatchObject({
      code: "UPLOAD_ATTEMPT_FAILED",
      retryable: false,
    });
    await expect(
      fixture.api.getUploadStatus({
        actor: owner,
        attemptId: plan.attemptId,
      }),
    ).resolves.toEqual({ state: "terminal", status: "failed" });
    await expect(
      fixture.api.completeUpload({ actor: owner, attemptId: plan.attemptId }),
    ).rejects.toMatchObject({
      code: "UPLOAD_ATTEMPT_FAILED",
      retryable: false,
    });
    expect(completionCalls).toBe(1);
    expect(aborted).toContain(attempt.multipartSessionId);
    expect(storage.sealedObjectKeys).toContain(attempt.objectKey);
  });

  it("retries cleanup without repeating terminal multipart completion", async () => {
    const storage = new FakeObjectStorage();
    const fixture = setupMultipart({
      storage,
      multipart: { thresholdBytes: 1 },
    });
    const originalAbort = storage.abortMultipartUpload.bind(storage);
    let completionCalls = 0;
    let abortCalls = 0;
    storage.completeMultipartUpload = async () => {
      completionCalls += 1;
      throw new FilepackError("UPLOAD_ATTEMPT_FAILED");
    };
    storage.abortMultipartUpload = async (input) => {
      abortCalls += 1;
      if (abortCalls === 1) {
        throw new Error("temporary abort failure");
      }
      await originalAbort(input);
    };
    const plan = await createLargePlan(fixture, 2);
    const attempt = await prepareAndRecordOnlyMultipartPart(fixture, plan);

    await expect(
      fixture.api.completeUpload({ actor: owner, attemptId: plan.attemptId }),
    ).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
      retryable: true,
    });
    await expect(
      fixture.api.getUploadStatus({
        actor: owner,
        attemptId: plan.attemptId,
      }),
    ).resolves.toEqual({ state: "terminal", status: "failed" });
    expect(storage.sealedObjectKeys).not.toContain(attempt.objectKey);

    await expect(
      fixture.api.completeUpload({ actor: owner, attemptId: plan.attemptId }),
    ).rejects.toMatchObject({
      code: "UPLOAD_ATTEMPT_FAILED",
      retryable: false,
    });
    expect(completionCalls).toBe(1);
    expect(abortCalls).toBe(2);
    expect(storage.sealedObjectKeys).toContain(attempt.objectKey);
  });

  it("aborts and seals an attached multipart session on expiry", async () => {
    const storage = new FakeObjectStorage();
    const fixture = setupMultipart({
      storage,
      multipart: { thresholdBytes: 1, attemptTtlSeconds: 60 },
    });
    const originalAbort = storage.abortMultipartUpload.bind(storage);
    const aborted: string[] = [];
    storage.abortMultipartUpload = async (input) => {
      aborted.push(input.sessionId);
      await originalAbort(input);
    };
    const plan = await createLargePlan(fixture, 2);
    await fixture.api.prepareUploadParts({
      actor: owner,
      attemptId: plan.attemptId,
      partNumbers: [1],
    });
    const attempt = fixture.records.attempts.get(plan.attemptId)?.attempt;
    if (
      attempt?.transferKind !== "multipart" ||
      attempt.multipartSessionId === undefined
    ) {
      throw new Error("expected attached multipart session");
    }
    vi.advanceTimersByTime(61_000);

    await expect(
      fixture.api.getUploadStatus({
        actor: owner,
        attemptId: plan.attemptId,
      }),
    ).resolves.toEqual({ state: "terminal", status: "expired" });
    expect(aborted).toContain(attempt.multipartSessionId);
    expect(storage.sealedObjectKeys).toContain(attempt.objectKey);
  });

  it("resumes multipart attempts from durable completed-part receipts", async () => {
    const storage = new FakeObjectStorage();
    const records = new FakeFileRecordStore();
    const api = createFilepack({
      storage,
      records,
      multipart: { thresholdBytes: 1, partSizeBytes: 5 * 1024 * 1024 },
      routes: {
        large: route({
          accepts: ["application/octet-stream"],
          maxFileSize: 6 * 1024 * 1024,
          maxFileCount: 1,
        }),
      },
    });
    const size = 5 * 1024 * 1024 + 2;
    const [plan] = await api.createUploadPlans({
      actor: owner,
      route: "large",
      routeInput: undefined,
      files: [{ name: "large.bin", type: "application/octet-stream", size }],
    });
    expect(plan?.target).toEqual({
      kind: "multipart",
      partSize: 5 * 1024 * 1024,
      partCount: 2,
      expiresAt: "2026-01-02T00:00:00.000Z",
    });
    if (plan?.target.kind !== "multipart") {
      throw new Error("expected multipart plan");
    }
    const prepared = await api.prepareUploadParts({
      actor: owner,
      attemptId: plan.attemptId,
      partNumbers: [1, 2],
    });
    const receipts: MultipartPartReceipt[] = [];
    for (const target of prepared.targets) {
      const attempt = records.attempts.get(plan.attemptId)?.attempt;
      const capability = target.headers[UPLOAD_CAPABILITY_HEADER];
      if (
        attempt?.transferKind !== "multipart" ||
        attempt.multipartSessionId === undefined ||
        capability === undefined
      ) {
        throw new Error("expected multipart transfer state");
      }
      const partSize = target.partNumber === 1 ? 5 * 1024 * 1024 : 2;
      const receipt = await storage.multipart.writeMultipartPart({
        capability,
        objectKey: attempt.objectKey,
        sessionId: attempt.multipartSessionId,
        partNumber: target.partNumber,
        contentType: "application/octet-stream",
        body: streamBytes(new Uint8Array(partSize)),
      });
      receipts.push({ partNumber: target.partNumber, etag: receipt.etag });
    }
    await api.recordUploadParts({
      actor: owner,
      attemptId: plan.attemptId,
      parts: [receipts[1] as MultipartPartReceipt],
    });
    const resumed = await api.getUploadStatus({
      actor: owner,
      attemptId: plan.attemptId,
    });
    expect(resumed).toMatchObject({
      state: "active",
      transfer: { kind: "multipart", completedPartNumbers: [2] },
    });
    await api.recordUploadParts({
      actor: owner,
      attemptId: plan.attemptId,
      parts: [receipts[0] as MultipartPartReceipt],
    });
    await expect(
      api.completeUpload({ actor: owner, attemptId: plan.attemptId }),
    ).resolves.toMatchObject({ id: plan.fileId, size });
  });
});
