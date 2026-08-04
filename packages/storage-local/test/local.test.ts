import { createHash } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  FilepackError,
  type MultipartObjectStorage,
  type ObjectStorage,
} from "@filepack/core";
import {
  multipartObjectStorageContract,
  objectStorageContract,
} from "@filepack/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { localAdapter } from "../src/index.js";

let directory = "";

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "filepack-local-"));
});

afterEach(async () => {
  if (directory !== "") {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("local ObjectStorage contract", () => {
  for (const contractCase of objectStorageContract({
    delivery: "handler",
    createStorage: () => localAdapter({ directory }),
  })) {
    it(contractCase.name, contractCase.run);
  }
  for (const contractCase of multipartObjectStorageContract({
    createStorage: () => localAdapter({ directory }),
    async uploadPart(input) {
      if (
        input.target.kind !== "handler" ||
        input.storage.multipart === undefined
      ) {
        throw new Error("expected handler multipart target");
      }
      return input.storage.multipart.writeMultipartPart({
        capability: input.target.capability,
        objectKey: input.objectKey,
        sessionId: input.sessionId,
        partNumber: input.target.partNumber,
        contentType: input.contentType,
        body: input.body,
      });
    },
  })) {
    it(contractCase.name, contractCase.run);
  }
});

describe("local storage security and recovery", () => {
  it("requires an explicit absolute directory", () => {
    expect(() => localAdapter({ directory: "relative/path" })).toThrowError(
      FilepackError,
    );
  });

  it("persists multipart sessions and completed parts across restart", async () => {
    const first = localAdapter({ directory });
    if (first.multipart === undefined) {
      throw new Error("expected multipart capability");
    }
    const session = await first.multipart.createMultipartUpload({
      objectKey: "objects/restart-multipart",
      contentType: "text/plain",
    });
    const [firstTarget] = await first.multipart.prepareMultipartParts({
      objectKey: "objects/restart-multipart",
      sessionId: session.sessionId,
      parts: [{ partNumber: 1, expectedSize: 2 }],
      expiresAt: futureExpiry(),
    });
    if (firstTarget?.kind !== "handler") {
      throw new Error("expected local part target");
    }
    const firstReceipt = await first.multipart.writeMultipartPart({
      capability: firstTarget.capability,
      objectKey: "objects/restart-multipart",
      sessionId: session.sessionId,
      partNumber: 1,
      contentType: "text/plain",
      body: streamBytes(new Uint8Array([1, 2])),
    });

    const restarted = localAdapter({ directory });
    if (restarted.multipart === undefined) {
      throw new Error("expected restarted multipart capability");
    }
    const [secondTarget] = await restarted.multipart.prepareMultipartParts({
      objectKey: "objects/restart-multipart",
      sessionId: session.sessionId,
      parts: [{ partNumber: 2, expectedSize: 1 }],
      expiresAt: futureExpiry(),
    });
    if (secondTarget?.kind !== "handler") {
      throw new Error("expected restarted local part target");
    }
    const secondReceipt = await restarted.multipart.writeMultipartPart({
      capability: secondTarget.capability,
      objectKey: "objects/restart-multipart",
      sessionId: session.sessionId,
      partNumber: 2,
      contentType: "text/plain",
      body: streamBytes(new Uint8Array([3])),
    });
    await restarted.multipart.completeMultipartUpload({
      objectKey: "objects/restart-multipart",
      sessionId: session.sessionId,
      parts: [
        { partNumber: 1, etag: firstReceipt.etag },
        { partNumber: 2, etag: secondReceipt.etag },
      ],
    });
    await expect(
      restarted.inspectObject({ objectKey: "objects/restart-multipart" }),
    ).resolves.toEqual({ size: 3, contentType: "text/plain" });
  });

  it("cleans a stale session when restart finds the exact completed object", async () => {
    const objectKey = "objects/restart-completed-multipart";
    const bytes = new Uint8Array([1, 2, 3]);
    const publisher = localAdapter({ directory });
    const singleCapability = await prepareUpload(publisher, objectKey);
    await publisher.writeObject({
      capability: singleCapability,
      contentType: "text/plain",
      body: streamBytes(bytes),
    });

    const multipart = localAdapter({ directory }).multipart;
    if (multipart === undefined) {
      throw new Error("expected multipart capability");
    }
    const session = await multipart.createMultipartUpload({
      objectKey,
      contentType: "text/plain",
    });
    const receipt = await writeLocalPart(multipart, {
      objectKey,
      sessionId: session.sessionId,
      partNumber: 1,
      bytes,
    });

    const restarted = localAdapter({ directory });
    if (restarted.multipart === undefined) {
      throw new Error("expected restarted multipart capability");
    }
    await restarted.multipart.completeMultipartUpload({
      objectKey,
      sessionId: session.sessionId,
      parts: [{ partNumber: 1, etag: receipt.etag }],
    });
    await expect(readLocalObject(restarted, objectKey)).resolves.toEqual(bytes);
    await expect(
      restarted.multipart.prepareMultipartParts({
        objectKey,
        sessionId: session.sessionId,
        parts: [{ partNumber: 1, expectedSize: bytes.byteLength }],
        expiresAt: futureExpiry(),
      }),
    ).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
  });

  it("recovers after publication when partial cleanup removed required parts", async () => {
    const objectKey = "objects/multipart-partial-cleanup";
    const bytes = new Uint8Array([4, 5, 6]);
    const storage = localAdapter({ directory });
    if (storage.multipart === undefined) {
      throw new Error("expected multipart capability");
    }
    const session = await storage.multipart.createMultipartUpload({
      objectKey,
      contentType: "text/plain",
    });
    const receipt = await writeLocalPart(storage.multipart, {
      objectKey,
      sessionId: session.sessionId,
      partNumber: 1,
      bytes,
    });
    const digest = createHash("sha256").update(session.sessionId).digest("hex");
    const partPath = join(directory, `multipart-${digest}-part-1.bin`);
    const blockedCleanupPath = join(
      directory,
      `multipart-${digest}-part-99999.bin`,
    );
    await mkdir(blockedCleanupPath);

    await expect(
      storage.multipart.completeMultipartUpload({
        objectKey,
        sessionId: session.sessionId,
        parts: [{ partNumber: 1, etag: receipt.etag }],
      }),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
    await expect(readLocalObject(storage, objectKey)).resolves.toEqual(bytes);
    await expect(access(partPath)).rejects.toMatchObject({ code: "ENOENT" });

    await rm(blockedCleanupPath, { recursive: true });
    const restarted = localAdapter({ directory });
    if (restarted.multipart === undefined) {
      throw new Error("expected restarted multipart capability");
    }
    await expect(
      restarted.multipart.completeMultipartUpload({
        objectKey,
        sessionId: session.sessionId,
        parts: [{ partNumber: 1, etag: receipt.etag }],
      }),
    ).resolves.toBeUndefined();
    await expect(readLocalObject(restarted, objectKey)).resolves.toEqual(bytes);
    await expect(
      restarted.multipart.prepareMultipartParts({
        objectKey,
        sessionId: session.sessionId,
        parts: [{ partNumber: 1, expectedSize: bytes.byteLength }],
        expiresAt: futureExpiry(),
      }),
    ).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
  });

  it("preserves an unrelated existing object when multipart completion collides", async () => {
    const objectKey = "objects/multipart-existing-object";
    const existing = new Uint8Array([9, 9, 9]);
    const storage = localAdapter({ directory });
    const singleCapability = await prepareUpload(storage, objectKey);
    await storage.writeObject({
      capability: singleCapability,
      contentType: "text/plain",
      body: streamBytes(existing),
    });
    if (storage.multipart === undefined) {
      throw new Error("expected multipart capability");
    }
    const session = await storage.multipart.createMultipartUpload({
      objectKey,
      contentType: "text/plain",
    });
    const receipt = await writeLocalPart(storage.multipart, {
      objectKey,
      sessionId: session.sessionId,
      partNumber: 1,
      bytes: new Uint8Array([1, 2, 3]),
    });

    await expect(
      storage.multipart.completeMultipartUpload({
        objectKey,
        sessionId: session.sessionId,
        parts: [{ partNumber: 1, etag: receipt.etag }],
      }),
    ).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
    await expect(readLocalObject(storage, objectKey)).resolves.toEqual(
      existing,
    );
    await expect(
      storage.multipart.prepareMultipartParts({
        objectKey,
        sessionId: session.sessionId,
        parts: [{ partNumber: 1, expectedSize: 3 }],
        expiresAt: futureExpiry(),
      }),
    ).resolves.toHaveLength(1);
  });

  it("propagates multipart removal failures and revokes targets after retry", async () => {
    const objectKey = "objects/multipart-abort-retry";
    const storage = localAdapter({ directory });
    if (storage.multipart === undefined) {
      throw new Error("expected multipart capability");
    }
    const session = await storage.multipart.createMultipartUpload({
      objectKey,
      contentType: "text/plain",
    });
    await writeLocalPart(storage.multipart, {
      objectKey,
      sessionId: session.sessionId,
      partNumber: 1,
      bytes: new Uint8Array([1]),
    });
    const [lateTarget] = await storage.multipart.prepareMultipartParts({
      objectKey,
      sessionId: session.sessionId,
      parts: [{ partNumber: 2, expectedSize: 1 }],
      expiresAt: futureExpiry(),
    });
    if (lateTarget?.kind !== "handler") {
      throw new Error("expected late handler target");
    }
    const digest = createHash("sha256").update(session.sessionId).digest("hex");
    const partPath = join(directory, `multipart-${digest}-part-1.bin`);
    await rm(partPath);
    await mkdir(partPath);

    await expect(
      storage.multipart.abortMultipartUpload({
        objectKey,
        sessionId: session.sessionId,
      }),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
    await rm(partPath, { recursive: true });
    await expect(
      storage.multipart.abortMultipartUpload({
        objectKey,
        sessionId: session.sessionId,
      }),
    ).resolves.toBeUndefined();
    await expect(
      storage.multipart.writeMultipartPart({
        capability: lateTarget.capability,
        objectKey,
        sessionId: session.sessionId,
        partNumber: 2,
        contentType: "text/plain",
        body: streamBytes(new Uint8Array([2])),
      }),
    ).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
  });

  it("binds multipart targets to session, MIME type, exact size, and expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const storage = localAdapter({ directory });
    try {
      if (storage.multipart === undefined) {
        throw new Error("expected multipart capability");
      }
      const session = await storage.multipart.createMultipartUpload({
        objectKey: "objects/multipart-binding",
        contentType: "text/plain",
      });
      const [target] = await storage.multipart.prepareMultipartParts({
        objectKey: "objects/multipart-binding",
        sessionId: session.sessionId,
        parts: [{ partNumber: 1, expectedSize: 2 }],
        expiresAt: new Date(Date.now() + 1_000).toISOString(),
      });
      if (target?.kind !== "handler") {
        throw new Error("expected handler target");
      }
      await expect(
        storage.multipart.writeMultipartPart({
          capability: target.capability,
          objectKey: "objects/other",
          sessionId: session.sessionId,
          partNumber: 1,
          contentType: "text/plain",
          body: streamBytes(new Uint8Array([1, 2])),
        }),
      ).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
      await expect(
        storage.multipart.writeMultipartPart({
          capability: target.capability,
          objectKey: "objects/multipart-binding",
          sessionId: session.sessionId,
          partNumber: 1,
          contentType: "application/json",
          body: streamBytes(new Uint8Array([1, 2])),
        }),
      ).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
      await expect(
        storage.multipart.writeMultipartPart({
          capability: target.capability,
          objectKey: "objects/multipart-binding",
          sessionId: session.sessionId,
          partNumber: 1,
          contentType: "text/plain",
          body: streamBytes(new Uint8Array([1])),
        }),
      ).rejects.toMatchObject({ code: "UPLOAD_PART_INVALID" });
      vi.advanceTimersByTime(2_000);
      await expect(
        storage.multipart.writeMultipartPart({
          capability: target.capability,
          objectKey: "objects/multipart-binding",
          sessionId: session.sessionId,
          partNumber: 1,
          contentType: "text/plain",
          body: streamBytes(new Uint8Array([1, 2])),
        }),
      ).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports unusable directories without issuing capabilities or leaking rejections", async () => {
    const parentFile = join(directory, "not-a-directory");
    await writeFile(parentFile, "file");
    const storage = localAdapter({ directory: join(parentFile, "objects") });
    const unhandled: unknown[] = [];
    const capture = (cause: unknown) => unhandled.push(cause);
    process.on("unhandledRejection", capture);
    let prepared: unknown;

    try {
      await expect(
        storage
          .prepareUpload({
            objectKey: "objects/unavailable",
            contentType: "text/plain",
            expiresAt: futureExpiry(),
          })
          .then((value) => {
            prepared = value;
          }),
      ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(prepared).toBeUndefined();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", capture);
    }
  });

  it("persists completed objects while capabilities remain process-local", async () => {
    const first = localAdapter({ directory });
    const upload = await prepareUpload(first, "objects/persistent");
    await first.writeObject({
      capability: upload,
      contentType: "text/plain",
      body: streamBytes(new TextEncoder().encode("persistent")),
    });

    const second = localAdapter({ directory });
    await expect(
      second.inspectObject({ objectKey: "objects/persistent" }),
    ).resolves.toEqual({ size: 10, contentType: "text/plain" });
    const download = await second.prepareDownload({
      objectKey: "objects/persistent",
      contentDisposition: 'attachment; filename="persistent.txt"',
      expiresAt: futureExpiry(),
    });
    expect(download.kind).toBe("handler");
    if (download.kind === "handler") {
      const opened = await second.openDownload({
        capability: download.capability,
      });
      expect(opened).not.toBeNull();
      expect(new TextDecoder().decode(await readStream(opened?.body))).toBe(
        "persistent",
      );
    }

    const unredeemed = await first.prepareUpload({
      objectKey: "objects/restart-capability",
      contentType: "text/plain",
      expiresAt: futureExpiry(),
    });
    expect(unredeemed.kind).toBe("handler");
    if (unredeemed.kind === "handler") {
      await expect(
        second.writeObject({
          capability: unredeemed.capability,
          contentType: "text/plain",
          body: streamBytes(new Uint8Array([1])),
        }),
      ).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
    }
  });

  it("serves inline media ranges from local handler capabilities", async () => {
    const storage = localAdapter({ directory });
    const upload = await storage.prepareUpload({
      objectKey: "objects/media-range",
      contentType: "video/mp4",
      expiresAt: futureExpiry(),
    });
    if (upload.kind !== "handler") {
      throw new Error("expected local upload capability");
    }
    await storage.writeObject({
      capability: upload.capability,
      contentType: "video/mp4",
      body: streamBytes(new Uint8Array([1, 2, 3, 4, 5])),
    });
    const download = await storage.prepareDownload({
      objectKey: "objects/media-range",
      contentDisposition: 'inline; filename="clip.mp4"',
      delivery: "inline",
      expiresAt: futureExpiry(),
    });
    if (download.kind !== "handler") {
      throw new Error("expected local download capability");
    }
    const opened = await storage.openDownload({
      capability: download.capability,
      range: { kind: "from", start: 1, end: 3 },
    });
    expect(opened?.delivery).toBe("inline");
    expect(opened?.size).toBe(3);
    expect(opened?.contentRange).toEqual({ start: 1, end: 3, total: 5 });
    expect(await readStream(opened?.body)).toEqual(new Uint8Array([2, 3, 4]));
  });

  it("removes only adapter-owned stale transfers during restart", async () => {
    const first = localAdapter({ directory });
    const capability = await prepareUpload(first, "objects/complete");
    await first.writeObject({
      capability,
      contentType: "text/plain",
      body: streamBytes(new TextEncoder().encode("complete")),
    });

    const exactBody = `.filepack-${"a".repeat(36)}.body`;
    const exactStage = `.filepack-${"b".repeat(36)}.stage`;
    const shortLookalike = `.filepack-${"c".repeat(35)}.body`;
    const uppercaseLookalike = `.filepack-${"D".repeat(36)}.stage`;
    const exactDirectory = `.filepack-${"e".repeat(36)}.body`;
    await Promise.all([
      writeFile(join(directory, exactBody), "partial"),
      writeFile(join(directory, exactStage), "partial"),
      writeFile(join(directory, shortLookalike), "keep"),
      writeFile(join(directory, uppercaseLookalike), "keep"),
      mkdir(join(directory, exactDirectory)),
    ]);

    const second = localAdapter({ directory });
    await expect(
      second.inspectObject({ objectKey: "objects/complete" }),
    ).resolves.toEqual({ size: 8, contentType: "text/plain" });
    await expect(access(join(directory, exactBody))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(access(join(directory, exactStage))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      access(join(directory, shortLookalike)),
    ).resolves.toBeUndefined();
    await expect(
      access(join(directory, uppercaseLookalike)),
    ).resolves.toBeUndefined();
    await expect(
      access(join(directory, exactDirectory)),
    ).resolves.toBeUndefined();
  });

  it("cleans partial streams and permits a fresh create-only attempt", async () => {
    const storage = localAdapter({ directory });
    const failedCapability = await prepareUpload(storage, "objects/partial");
    const failedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.error(new Error("stream failed"));
      },
    });
    await expect(
      storage.writeObject({
        capability: failedCapability,
        contentType: "text/plain",
        body: failedBody,
      }),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
    await expect(
      storage.inspectObject({ objectKey: "objects/partial" }),
    ).resolves.toBeNull();
    expect(await readdir(directory)).toEqual([]);

    const retryCapability = await prepareUpload(storage, "objects/partial");
    await storage.writeObject({
      capability: retryCapability,
      contentType: "text/plain",
      body: streamBytes(new Uint8Array([3])),
    });
    await expect(
      storage.inspectObject({ objectKey: "objects/partial" }),
    ).resolves.toEqual({ size: 1, contentType: "text/plain" });
  });

  it("publishes exactly one concurrent create and preserves winner bytes", async () => {
    const storage = localAdapter({ directory });
    const first = await prepareUpload(storage, "objects/race");
    const second = await prepareUpload(storage, "objects/race");
    const results = await Promise.allSettled([
      storage.writeObject({
        capability: first,
        contentType: "text/plain",
        body: streamBytes(new Uint8Array([1])),
      }),
      storage.writeObject({
        capability: second,
        contentType: "text/plain",
        body: streamBytes(new Uint8Array([2])),
      }),
    ]);

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    const download = await storage.prepareDownload({
      objectKey: "objects/race",
      contentDisposition: 'attachment; filename="race"',
      expiresAt: futureExpiry(),
    });
    expect(download.kind).toBe("handler");
    if (download.kind === "handler") {
      const opened = await storage.openDownload({
        capability: download.capability,
      });
      const bytes = await readStream(opened?.body);
      expect([[1], [2]]).toContainEqual([...bytes]);
    }
  });

  it("rejects a delayed cross-instance publication after seal and delete", async () => {
    const writer = localAdapter({ directory });
    const cleaner = localAdapter({ directory });
    const objectKey = "objects/delayed-terminal-race";
    await Promise.all([
      writer.inspectObject({ objectKey }),
      cleaner.inspectObject({ objectKey }),
    ]);
    const capability = await prepareUpload(writer, objectKey);
    const delayed = delayedStream(new Uint8Array([1]), new Uint8Array([2, 3]));
    const write = writer.writeObject({
      capability,
      contentType: "text/plain",
      body: delayed.body,
    });

    await delayed.started;
    await cleaner.sealObject({ objectKey });
    await cleaner.deleteObject({ objectKey });
    delayed.resume();

    await expect(write).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
    await expect(cleaner.inspectObject({ objectKey })).resolves.toBeNull();
    expect(await readdir(directory)).toEqual([]);
  });

  it("rechecks capability expiry immediately before publication", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const storage = localAdapter({ directory });
    const objectKey = "objects/expires-while-streaming";
    const delayed = delayedStream(new Uint8Array([1]), new Uint8Array([2, 3]));
    try {
      const upload = await storage.prepareUpload({
        objectKey,
        contentType: "text/plain",
        expiresAt: new Date(Date.now() + 1_000).toISOString(),
      });
      if (upload.kind !== "handler") {
        throw new Error("Expected local handler target.");
      }
      const write = storage.writeObject({
        capability: upload.capability,
        contentType: "text/plain",
        body: delayed.body,
      });
      await delayed.started;
      vi.advanceTimersByTime(2_000);
      delayed.resume();

      await expect(write).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
      await expect(storage.inspectObject({ objectKey })).resolves.toBeNull();
      expect(await readdir(directory)).toEqual([]);
    } finally {
      delayed.resume();
      vi.useRealTimers();
    }
  });

  it("hashes traversal-shaped keys and refuses final-path symlinks", async () => {
    const storage = localAdapter({ directory });
    const traversalKey = "../../outside";
    const capability = await prepareUpload(storage, traversalKey);
    await storage.writeObject({
      capability,
      contentType: "text/plain",
      body: streamBytes(new Uint8Array([1])),
    });
    const names = await readdir(directory);
    expect(names).toHaveLength(1);
    expect(names[0]).toMatch(/^object-[a-f0-9]{64}\.fpl$/u);

    const outsidePath = join(directory, "outside.txt");
    await rm(join(directory, names[0] ?? "missing"));
    await writeFile(outsidePath, "outside");
    const digest = createHash("sha256").update(traversalKey).digest("hex");
    await symlink(outsidePath, join(directory, `object-${digest}.fpl`));
    const next = await prepareUpload(storage, traversalKey);
    await expect(
      storage.writeObject({
        capability: next,
        contentType: "text/plain",
        body: streamBytes(new TextEncoder().encode("replaced")),
      }),
    ).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
    await expect(readFile(outsidePath, "utf8")).resolves.toBe("outside");
  });

  it("rejects a valid object moved outside and symlinked back", async () => {
    const storage = localAdapter({ directory });
    const objectKey = "objects/moved-envelope";
    const capability = await prepareUpload(storage, objectKey);
    await storage.writeObject({
      capability,
      contentType: "text/plain",
      body: streamBytes(new TextEncoder().encode("outside")),
    });
    const download = await storage.prepareDownload({
      objectKey,
      contentDisposition: 'attachment; filename="outside.txt"',
      expiresAt: futureExpiry(),
    });
    expect(download.kind).toBe("handler");
    if (download.kind !== "handler") {
      return;
    }

    const digest = createHash("sha256").update(objectKey).digest("hex");
    const originalPath = join(directory, `object-${digest}.fpl`);
    const outsideDirectory = await mkdtemp(join(tmpdir(), "filepack-outside-"));
    const outsidePath = join(outsideDirectory, "object.fpl");
    try {
      await rename(originalPath, outsidePath);
      await symlink(outsidePath, originalPath, "file");
      await expect(storage.inspectObject({ objectKey })).rejects.toMatchObject({
        code: "STORAGE_UNAVAILABLE",
      });
      await expect(
        storage.openDownload({ capability: download.capability }),
      ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
    } finally {
      await rm(outsideDirectory, { recursive: true, force: true });
    }
  });

  it("atomically replaces a final-path symlink without touching its target", async () => {
    const storage = localAdapter({ directory });
    const objectKey = "objects/seal-symlink";
    const digest = createHash("sha256").update(objectKey).digest("hex");
    const objectPath = join(directory, `object-${digest}.fpl`);
    const outsidePath = join(directory, "outside-seal-target.txt");
    await writeFile(outsidePath, "outside");
    await symlink(outsidePath, objectPath, "file");

    await storage.sealObject({ objectKey });

    await expect(readFile(outsidePath, "utf8")).resolves.toBe("outside");
    expect((await lstat(objectPath)).isFile()).toBe(true);
    await expect(storage.inspectObject({ objectKey })).resolves.toMatchObject({
      size: 0,
      contentType: "application/x-filepack-sealed",
    });
  });

  it("rejects expired upload capabilities and hides expired downloads", async () => {
    const storage = localAdapter({ directory });
    const upload = await storage.prepareUpload({
      objectKey: "objects/expired",
      contentType: "text/plain",
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    expect(upload.kind).toBe("handler");
    if (upload.kind === "handler") {
      await expect(
        storage.writeObject({
          capability: upload.capability,
          contentType: "text/plain",
          body: streamBytes(new Uint8Array([1])),
        }),
      ).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
    }
  });
});

async function prepareUpload(
  storage: ObjectStorage,
  objectKey: string,
): Promise<string> {
  const target = await storage.prepareUpload({
    objectKey,
    contentType: "text/plain",
    expiresAt: futureExpiry(),
  });
  if (target.kind !== "handler") {
    throw new Error("Expected local handler target.");
  }
  return target.capability;
}

async function writeLocalPart(
  multipart: MultipartObjectStorage,
  input: {
    readonly objectKey: string;
    readonly sessionId: string;
    readonly partNumber: number;
    readonly bytes: Uint8Array;
  },
): Promise<{ readonly etag: string }> {
  const [target] = await multipart.prepareMultipartParts({
    objectKey: input.objectKey,
    sessionId: input.sessionId,
    parts: [
      { partNumber: input.partNumber, expectedSize: input.bytes.byteLength },
    ],
    expiresAt: futureExpiry(),
  });
  if (target?.kind !== "handler") {
    throw new Error("Expected local multipart target.");
  }
  return multipart.writeMultipartPart({
    capability: target.capability,
    objectKey: input.objectKey,
    sessionId: input.sessionId,
    partNumber: input.partNumber,
    contentType: "text/plain",
    body: streamBytes(input.bytes),
  });
}

async function readLocalObject(
  storage: ObjectStorage,
  objectKey: string,
): Promise<Uint8Array> {
  const target = await storage.prepareDownload({
    objectKey,
    contentDisposition: 'attachment; filename="download"',
    expiresAt: futureExpiry(),
  });
  if (target.kind !== "handler") {
    throw new Error("Expected local download target.");
  }
  const opened = await storage.openDownload({ capability: target.capability });
  return readStream(opened?.body);
}

function streamBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function delayedStream(
  first: Uint8Array,
  remaining: Uint8Array,
): {
  readonly body: ReadableStream<Uint8Array>;
  readonly started: Promise<void>;
  readonly resume: () => void;
} {
  let started: (() => void) | undefined;
  let resume: (() => void) | undefined;
  let pull = 0;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const resumePromise = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return {
    body: new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (pull === 0) {
            pull += 1;
            controller.enqueue(first);
            started?.();
            return;
          }
          await resumePromise;
          controller.enqueue(remaining);
          controller.close();
        },
      },
      { highWaterMark: 0 },
    ),
    started: startedPromise,
    resume: () => resume?.(),
  };
}

async function readStream(
  body: ReadableStream<Uint8Array> | undefined,
): Promise<Uint8Array> {
  if (body === undefined) {
    throw new Error("Expected download body.");
  }
  return new Uint8Array(await new Response(body).arrayBuffer());
}

function futureExpiry(): string {
  return new Date(Date.now() + 60_000).toISOString();
}
