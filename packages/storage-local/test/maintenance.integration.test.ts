import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { memoryAdapter } from "@filepack/adapter-memory";
import {
  createFilepack,
  route,
  type FilepackApi,
  type FilepackHandler,
  type UploadPlan,
} from "@filepack/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { localAdapter } from "../src/index.js";

const actor = { id: "maintenance-owner" } as const;
const descriptor = {
  name: "report.pdf",
  type: "application/pdf",
  size: 3,
} as const;
const routes = {
  documents: route({
    accepts: ["application/pdf"],
    maxFileSize: 10,
    maxFileCount: 1,
  }),
} as const;

let directory = "";

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "filepack-maintenance-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
});

afterEach(async () => {
  vi.useRealTimers();
  if (directory !== "") {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("local storage maintenance integration", () => {
  it("reaps, settles cleanup, and reconciles real local objects", async () => {
    const records = memoryAdapter();
    const storage = localAdapter({ directory });
    const api = createFilepack({
      records,
      storage,
      cleanupSettlementSeconds: 2,
      uploadTargetTtlSeconds: 1,
      multipart: false,
      routes,
    });
    const handler = api.handler({ auth: () => actor });

    const readyPlan = await createPlan(api);
    await upload(handler, readyPlan);
    await api.completeUpload({ actor, attemptId: readyPlan.attemptId });

    const expiredPlan = await createPlan(api);
    await upload(handler, expiredPlan);
    vi.advanceTimersByTime(2_000);

    await expect(api.reapExpiredUploads()).resolves.toEqual({ expired: 1 });
    vi.advanceTimersByTime(2_000);
    await expect(api.runObjectCleanup()).resolves.toMatchObject({
      claimed: 1,
      deleted: 1,
      failed: 0,
    });

    const completed = await records.getAttemptForCompletion({
      attemptId: readyPlan.attemptId,
      ownerId: actor.id,
    });
    if (completed?.state !== "completed") {
      throw new Error("Expected completed local file record.");
    }
    await storage.deleteObject({ objectKey: completed.file.objectKey });

    await expect(api.reconcileReadyFiles()).resolves.toEqual({
      checked: 1,
      missingFileIds: [readyPlan.fileId],
      nextCursor: undefined,
    });
  });
});

async function createPlan(
  api: FilepackApi<typeof routes>,
): Promise<UploadPlan> {
  const [plan] = await api.createUploadPlans({
    actor,
    route: "documents",
    routeInput: undefined,
    files: [descriptor],
  });
  if (plan === undefined || plan.target.kind !== "single") {
    throw new Error("Expected one single-request upload plan.");
  }
  return plan;
}

async function upload(
  handler: FilepackHandler,
  plan: UploadPlan,
): Promise<void> {
  if (plan.target.kind !== "single") {
    throw new Error("Expected single-request target.");
  }
  const response = await handler.PUT(
    new Request(new URL(plan.target.url, "https://app.test"), {
      method: "PUT",
      headers: {
        ...plan.target.headers,
        "content-type": descriptor.type,
      },
      body: new Uint8Array([1, 2, 3]),
    }),
  );
  expect(response.status).toBe(204);
}
