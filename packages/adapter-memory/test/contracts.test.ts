import { fileRecordStoreContract } from "@filepack/core/testing";
import { describe, expect, it } from "vitest";

import { memoryAdapter } from "../src/index.js";

describe("memory FileRecordStore contract", () => {
  for (const contractCase of fileRecordStoreContract({
    createStore: memoryAdapter,
  })) {
    it(contractCase.name, contractCase.run);
  }
});

describe("memory isolation", () => {
  it("does not expose stored route metadata by reference", async () => {
    const store = memoryAdapter();
    const metadata = { nested: { value: "original" } };
    await store.createPending({
      file: {
        id: "file-isolation",
        ownerId: "owner-1",
        route: "files",
        status: "pending",
        name: "file.txt",
        declaredContentType: "text/plain",
        declaredSize: 1,
        routeMetadata: metadata,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      attempt: {
        id: "attempt-isolation",
        fileId: "file-isolation",
        ownerId: "owner-1",
        status: "active",
        transferKind: "single",
        objectKey: "objects/isolation",
        expectedContentType: "text/plain",
        expectedSize: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2026-01-01T00:15:00.000Z",
        deleteAfter: "2026-01-08T00:15:00.000Z",
      },
    });

    metadata.nested.value = "mutated";
    const completed = await store.completeAttempt({
      attemptId: "attempt-isolation",
      ownerId: "owner-1",
      object: {
        objectKey: "objects/isolation",
        contentType: "text/plain",
        size: 1,
      },
      completedAt: "2026-01-01T00:01:00.000Z",
    });

    expect(completed?.state).toBe("completed");
    if (completed?.state === "completed") {
      expect(completed.file.routeMetadata).toEqual({
        nested: { value: "original" },
      });
    }
  });
});

describe("memory cursors", () => {
  it.each([
    "",
    "%",
    "missing-separator",
    encodeURIComponent("not-a-date\nfile-1"),
    encodeURIComponent("1\nfile-1"),
    encodeURIComponent("2026-01-01T00:00:00.000Z\nfile-1\nextra"),
  ])(
    "rejects malformed cursor %# with stable request signaling",
    async (cursor) => {
      const store = memoryAdapter();

      await expect(
        store.listReadyFilesByOwner({ ownerId: "owner-1", cursor, limit: 1 }),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      await expect(
        store.listReadyFilesForReconciliation({ cursor, limit: 1 }),
      ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    },
  );
});
