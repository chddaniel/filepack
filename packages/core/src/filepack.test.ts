import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFilepack } from "./filepack.js";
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
  });
  return { api, records, storage };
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
});
