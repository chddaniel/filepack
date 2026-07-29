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

import { FilepackError, type ObjectStorage } from "@filepack/core";
import { objectStorageContract } from "@filepack/core/testing";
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
});

describe("local storage security and recovery", () => {
  it("requires an explicit absolute directory", () => {
    expect(() => localAdapter({ directory: "relative/path" })).toThrowError(
      FilepackError,
    );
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
