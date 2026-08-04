import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createHash, createHmac, type Hash, type Hmac } from "node:crypto";
import type { AddressInfo } from "node:net";

import { S3Client } from "@aws-sdk/client-s3";
import type {
  DirectDownloadTransferInput,
  DirectUploadTransferInput,
  MultipartPartTransferInput,
} from "@filepack/core/testing";
import {
  multipartObjectStorageContract,
  objectStorageContract,
} from "@filepack/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { r2Adapter, s3Adapter } from "../src/index.js";

const ACCESS_KEY_ID = "FILEPACKTESTACCESS";
const SECRET_ACCESS_KEY = "filepack-test-secret-never-in-a-target";
const BUCKET = "filepack-test";

let fixture: S3HttpFixture;
let client: S3Client;

beforeEach(async () => {
  fixture = new S3HttpFixture();
  await fixture.start();
  client = createClient(fixture.endpoint);
});

afterEach(async () => {
  client.destroy();
  await fixture.stop();
});

describe("S3 ObjectStorage contract over an HTTP fixture", () => {
  for (const contractCase of objectStorageContract({
    delivery: "direct",
    createStorage: () => s3Adapter({ client, bucket: BUCKET }),
    upload: executeUpload,
    download: executeDownload,
  })) {
    it(contractCase.name, contractCase.run);
  }
  for (const contractCase of multipartObjectStorageContract({
    createStorage: () => s3Adapter({ client, bucket: BUCKET }),
    uploadPart: executeMultipartPart,
  })) {
    it(contractCase.name, contractCase.run);
  }
});

describe("S3 signing and errors", () => {
  it("signs required upload headers without exposing the secret key", async () => {
    const storage = s3Adapter({ client, bucket: BUCKET });
    const target = await storage.prepareUpload({
      objectKey: "objects/signed",
      contentType: "image/png",
      expiresAt: futureExpiry(),
    });
    expect(target.kind).toBe("direct");
    if (target.kind === "direct") {
      const url = new URL(target.url);
      const signedHeaders =
        url.searchParams.get("X-Amz-SignedHeaders")?.split(";") ?? [];
      expect(signedHeaders).toEqual(
        expect.arrayContaining(["content-type", "host", "if-none-match"]),
      );
      expect(target.headers).toEqual({
        "content-type": "image/png",
        "if-none-match": "*",
      });
      expect(url.pathname).toBe(`/${BUCKET}/objects/signed`);
      expect(Number(url.searchParams.get("X-Amz-Expires"))).toBeGreaterThan(0);
      expect(Number(url.searchParams.get("X-Amz-Expires"))).toBeLessThanOrEqual(
        60,
      );
      expect(target.url).not.toContain(SECRET_ACCESS_KEY);
      expect(target.url).not.toContain("x-amz-checksum");
      expect(JSON.stringify(target.headers)).not.toContain(SECRET_ACCESS_KEY);
      expect(JSON.stringify(target.headers).toLowerCase()).not.toContain(
        "authorization",
      );
    }
  });

  it("encodes attachment disposition into the signed download URL", async () => {
    const storage = s3Adapter({ client, bucket: BUCKET });
    const target = await storage.prepareDownload({
      objectKey: "objects/download",
      contentDisposition: 'attachment; filename="download.txt"',
      expiresAt: futureExpiry(),
    });
    expect(target.kind).toBe("direct");
    if (target.kind === "direct") {
      expect(
        new URL(target.url).searchParams.get("response-content-disposition"),
      ).toBe('attachment; filename="download.txt"');
    }
  });

  it("encodes inline delivery into the signed download URL", async () => {
    const storage = s3Adapter({ client, bucket: BUCKET });
    const target = await storage.prepareDownload({
      objectKey: "objects/inline-download",
      contentDisposition: 'inline; filename="clip.mp4"',
      delivery: "inline",
      expiresAt: futureExpiry(),
    });
    expect(target.kind).toBe("direct");
    expect(target.delivery).toBe("inline");
    if (target.kind === "direct") {
      expect(
        new URL(target.url).searchParams.get("response-content-disposition"),
      ).toBe('inline; filename="clip.mp4"');
    }
  });

  it("distinguishes an absent object from a temporary storage failure", async () => {
    const storage = s3Adapter({ client, bucket: BUCKET });
    await expect(
      storage.inspectObject({ objectKey: "objects/missing" }),
    ).resolves.toBeNull();
    await expect(
      storage.inspectObject({ objectKey: "objects/fail" }),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE", retryable: true });
    await expect(
      storage.deleteObject({ objectKey: "objects/fail" }),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE", retryable: true });
  });

  it("proves AWS HeadObject NotFound against the bucket", async () => {
    const storage = s3Adapter({ client, bucket: BUCKET });
    await expect(
      storage.inspectObject({ objectKey: "objects/aws-not-found" }),
    ).resolves.toBeNull();
    expect(fixture.bucketHeadCount).toBe(1);
  });

  it("accepts an explicit NoSuchKey response without a bucket probe", async () => {
    vi.spyOn(client, "send").mockRejectedValueOnce(
      Object.assign(new Error("NoSuchKey"), {
        name: "NoSuchKey",
        $metadata: { httpStatusCode: 404 },
      }),
    );
    const storage = s3Adapter({ client, bucket: BUCKET });
    await expect(
      storage.inspectObject({ objectKey: "objects/explicit-no-such-key" }),
    ).resolves.toBeNull();
    expect(fixture.bucketHeadCount).toBe(0);
  });

  it("handles NoSuchUpload only when aborting or a final object exists", async () => {
    const storage = s3Adapter({ client, bucket: BUCKET });
    if (storage.multipart === undefined) {
      throw new Error("expected multipart capability");
    }
    const noSuchUpload = () =>
      Object.assign(new Error("NoSuchUpload"), {
        name: "NoSuchUpload",
        $metadata: { httpStatusCode: 404 },
      });

    fixture.objects.set("objects/completed-before-retry", {
      body: new Uint8Array([1]),
      contentType: "text/plain",
    });
    vi.spyOn(client, "send").mockRejectedValueOnce(noSuchUpload());
    await expect(
      storage.multipart.completeMultipartUpload({
        objectKey: "objects/completed-before-retry",
        sessionId: "missing-session",
        parts: [{ partNumber: 1, etag: '"etag"' }],
      }),
    ).resolves.toBeUndefined();

    vi.spyOn(client, "send").mockRejectedValueOnce(noSuchUpload());
    await expect(
      storage.multipart.completeMultipartUpload({
        objectKey: "objects/missing-session-and-object",
        sessionId: "missing-session",
        parts: [{ partNumber: 1, etag: '"etag"' }],
      }),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });

    vi.spyOn(client, "send").mockRejectedValueOnce(noSuchUpload());
    await expect(
      storage.multipart.abortMultipartUpload({
        objectKey: "objects/missing-session-and-object",
        sessionId: "missing-session",
      }),
    ).resolves.toBeUndefined();
  });

  it("reports 409 multipart publication conflicts as terminal", async () => {
    const storage = s3Adapter({ client, bucket: BUCKET });
    if (storage.multipart === undefined) {
      throw new Error("expected multipart capability");
    }
    const objectKey = "objects/conditional-request-conflict";
    fixture.multipartCompletionConflictKeys.add(objectKey);
    const session = await storage.multipart.createMultipartUpload({
      objectKey,
      contentType: "text/plain",
    });
    const [target] = await storage.multipart.prepareMultipartParts({
      objectKey,
      sessionId: session.sessionId,
      parts: [{ partNumber: 1, expectedSize: 1 }],
      expiresAt: futureExpiry(),
    });
    if (target === undefined) {
      throw new Error("expected multipart part target");
    }
    const receipt = await executeMultipartPart({
      storage,
      target,
      objectKey,
      sessionId: session.sessionId,
      contentType: "text/plain",
      body: new Blob([new Uint8Array([1])]).stream(),
    });

    await expect(
      storage.multipart.completeMultipartUpload({
        objectKey,
        sessionId: session.sessionId,
        parts: [{ partNumber: 1, etag: receipt.etag }],
      }),
    ).rejects.toMatchObject({
      code: "UPLOAD_ATTEMPT_FAILED",
      retryable: false,
    });
    expect(fixture.objects.has(objectKey)).toBe(false);
    expect(fixture.multipartUploads.has(session.sessionId)).toBe(true);
  });

  it("keeps an unrelated HTTP 409 as a storage failure", async () => {
    const storage = s3Adapter({ client, bucket: BUCKET });
    if (storage.multipart === undefined) {
      throw new Error("expected multipart capability");
    }
    const objectKey = "objects/unrelated-conflict";
    fixture.multipartUnknownConflictKeys.add(objectKey);
    const session = await storage.multipart.createMultipartUpload({
      objectKey,
      contentType: "text/plain",
    });

    await expect(
      storage.multipart.completeMultipartUpload({
        objectKey,
        sessionId: session.sessionId,
        parts: [{ partNumber: 1, etag: '"unused"' }],
      }),
    ).rejects.toMatchObject({
      code: "STORAGE_UNAVAILABLE",
      retryable: true,
    });
    expect(fixture.multipartUploads.has(session.sessionId)).toBe(true);
  });

  it("preserves an existing object and settles 412 multipart sessions", async () => {
    const storage = s3Adapter({ client, bucket: BUCKET });
    if (storage.multipart === undefined) {
      throw new Error("expected multipart capability");
    }
    const objectKey = "objects/multipart-precondition-failed";
    const session = await storage.multipart.createMultipartUpload({
      objectKey,
      contentType: "text/plain",
    });
    const [target] = await storage.multipart.prepareMultipartParts({
      objectKey,
      sessionId: session.sessionId,
      parts: [{ partNumber: 1, expectedSize: 1 }],
      expiresAt: futureExpiry(),
    });
    if (target === undefined) {
      throw new Error("expected multipart part target");
    }
    const receipt = await executeMultipartPart({
      storage,
      target,
      objectKey,
      sessionId: session.sessionId,
      contentType: "text/plain",
      body: new Blob([new Uint8Array([1])]).stream(),
    });
    const existing = new Uint8Array([9, 8, 7]);
    fixture.objects.set(objectKey, {
      body: existing,
      contentType: "text/plain",
    });
    fixture.multipartAbortFailureKeys.add(objectKey);

    await expect(
      storage.multipart.completeMultipartUpload({
        objectKey,
        sessionId: session.sessionId,
        parts: [{ partNumber: 1, etag: receipt.etag }],
      }),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
    expect(fixture.multipartUploads.has(session.sessionId)).toBe(true);

    fixture.multipartAbortFailureKeys.delete(objectKey);
    await expect(
      storage.multipart.completeMultipartUpload({
        objectKey,
        sessionId: session.sessionId,
        parts: [{ partNumber: 1, etag: receipt.etag }],
      }),
    ).resolves.toBeUndefined();
    expect(fixture.objects.get(objectKey)?.body).toEqual(existing);
    expect(fixture.multipartUploads.has(session.sessionId)).toBe(false);
  });

  it("does not classify bucket or generic 404 failures as absent objects", async () => {
    const storage = s3Adapter({ client, bucket: BUCKET });
    await expect(
      storage.inspectObject({ objectKey: "objects/no-such-bucket" }),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
    vi.spyOn(client, "send").mockRejectedValueOnce(
      Object.assign(new Error("UnexpectedNotFound"), {
        name: "UnexpectedNotFound",
        $metadata: { httpStatusCode: 404 },
      }),
    );
    await expect(
      storage.inspectObject({ objectKey: "objects/generic-404" }),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
    await expect(
      storage.deleteObject({ objectKey: "objects/delete-no-such-key" }),
    ).resolves.toBeUndefined();
    await expect(
      storage.deleteObject({ objectKey: "objects/delete-no-such-bucket" }),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
    await expect(
      storage.deleteObject({ objectKey: "objects/delete-generic-404" }),
    ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
  });

  it("retains host signing configuration and credential providers", async () => {
    let credentialCalls = 0;
    let hashConstructions = 0;
    class ObservedSha256 {
      private readonly hash: Hash | Hmac;

      constructor(secret?: string | ArrayBuffer | ArrayBufferView) {
        hashConstructions += 1;
        this.hash =
          secret === undefined
            ? createHash("sha256")
            : createHmac("sha256", secret as Uint8Array);
      }

      update(bytes: Uint8Array): void {
        this.hash.update(bytes);
      }

      async digest(): Promise<Uint8Array> {
        return new Uint8Array(this.hash.digest());
      }
    }
    const credentials = async () => {
      credentialCalls += 1;
      return {
        accessKeyId: "PROVIDERACCESS",
        secretAccessKey: "provider-secret",
      };
    };
    const configuredClient = new S3Client({
      region: "us-east-1",
      useGlobalEndpoint: true,
      credentials,
      sha256: ObservedSha256,
    });
    try {
      const storage = s3Adapter({ client: configuredClient, bucket: BUCKET });
      const target = await storage.prepareUpload({
        objectKey: "objects/global-endpoint",
        contentType: "text/plain",
        expiresAt: futureExpiry(),
      });
      expect(target.kind).toBe("direct");
      if (target.kind === "direct") {
        const url = new URL(target.url);
        expect(url.hostname).toBe(`${BUCKET}.s3.amazonaws.com`);
        expect(url.pathname).toBe("/objects/global-endpoint");
        expect(url.searchParams.get("X-Amz-Credential")).toContain(
          "PROVIDERACCESS/",
        );
        expect(url.searchParams.has("x-amz-checksum-crc32")).toBe(false);
      }
      expect(credentialCalls).toBeGreaterThan(0);
      expect(hashConstructions).toBeGreaterThan(0);
    } finally {
      configuredClient.destroy();
    }
  });

  it("has no handler-mode transfer escape hatch", async () => {
    const storage = s3Adapter({ client, bucket: BUCKET });
    await expect(
      storage.writeObject({
        capability: "unavailable",
        contentType: "text/plain",
        body: new ReadableStream<Uint8Array>(),
      }),
    ).rejects.toMatchObject({ code: "UPLOAD_CONFLICT" });
    await expect(
      storage.openDownload({ capability: "unavailable" }),
    ).resolves.toBeNull();
  });

  it("configures R2 endpoint and region while reusing direct S3 behavior", async () => {
    const storage = r2Adapter({
      accountId: "a".repeat(32),
      bucket: BUCKET,
      credentials: {
        accessKeyId: ACCESS_KEY_ID,
        secretAccessKey: SECRET_ACCESS_KEY,
      },
    });
    const target = await storage.prepareUpload({
      objectKey: "objects/r2",
      contentType: "text/plain",
      expiresAt: futureExpiry(),
    });
    expect(target.kind).toBe("direct");
    if (target.kind === "direct") {
      const url = new URL(target.url);
      expect(url.hostname).toBe(
        `${BUCKET}.${"a".repeat(32)}.r2.cloudflarestorage.com`,
      );
      expect(url.searchParams.get("X-Amz-Credential")).toContain("/auto/s3/");
      expect(target.headers["if-none-match"]).toBe("*");
    }
  });

  it("rejects unsafe public configuration", () => {
    expect(() => s3Adapter({ client, bucket: "" })).toThrowError();
    expect(() =>
      r2Adapter({
        accountId: "not-an-account-id",
        bucket: BUCKET,
        credentials: {
          accessKeyId: ACCESS_KEY_ID,
          secretAccessKey: SECRET_ACCESS_KEY,
        },
      }),
    ).toThrowError();
  });
});

function createClient(endpoint: string): S3Client {
  return new S3Client({
    region: "us-east-1",
    endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
    },
  });
}

async function executeUpload(input: DirectUploadTransferInput): Promise<void> {
  const response = await fetch(input.target.url, {
    method: input.target.method,
    headers: {
      ...input.target.headers,
      "content-type": input.contentType,
    },
    body: await new Response(input.body).arrayBuffer(),
  });
  if (!response.ok) {
    throw new Error(`S3 fixture upload failed with ${response.status}.`);
  }
}

async function executeDownload(input: DirectDownloadTransferInput) {
  const response = await fetch(input.target.url);
  if (!response.ok || response.body === null) {
    return null;
  }
  const size = Number(response.headers.get("content-length"));
  return {
    body: response.body,
    size,
    contentType: response.headers.get("content-type"),
    delivery: input.target.delivery,
  };
}

async function executeMultipartPart(
  input: MultipartPartTransferInput,
): Promise<{ readonly etag: string }> {
  if (input.target.kind !== "direct") {
    throw new Error("expected direct multipart target");
  }
  const response = await fetch(input.target.url, {
    method: input.target.method,
    headers: input.target.headers,
    body: await new Response(input.body).arrayBuffer(),
  });
  const etag = response.headers.get("etag");
  if (!response.ok || etag === null) {
    throw new Error(`S3 fixture part upload failed with ${response.status}.`);
  }
  return { etag };
}

interface StoredObject {
  readonly body: Uint8Array;
  readonly contentType: string;
}

class S3HttpFixture {
  readonly objects = new Map<string, StoredObject>();
  readonly multipartAbortFailureKeys = new Set<string>();
  readonly multipartCompletionConflictKeys = new Set<string>();
  readonly multipartUnknownConflictKeys = new Set<string>();
  readonly multipartUploads = new Map<
    string,
    {
      readonly key: string;
      readonly contentType: string;
      readonly parts: Map<number, StoredObject & { readonly etag: string }>;
    }
  >();
  bucketHeadCount = 0;
  private bucketMissing = false;
  private server: Server | undefined;
  endpoint = "";

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch(() => {
        response.writeHead(500);
        response.end();
      });
    });
    await new Promise<void>((resolve) => {
      this.server?.listen(0, "127.0.0.1", resolve);
    });
    const address = this.server.address() as AddressInfo;
    this.endpoint = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server?.close((error) =>
        error === undefined ? resolve() : reject(error),
      );
    });
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const url = new URL(request.url ?? "/", this.endpoint);
    if (
      request.method === "HEAD" &&
      (url.pathname === `/${BUCKET}` || url.pathname === `/${BUCKET}/`)
    ) {
      this.bucketHeadCount += 1;
      if (this.bucketMissing) {
        writeS3Error(response, 404, "NoSuchBucket");
        return;
      }
      response.writeHead(200);
      response.end();
      return;
    }
    const key = decodeURIComponent(url.pathname.slice(`/${BUCKET}/`.length));
    if (key === "objects/fail") {
      writeS3Error(response, 503, "ServiceUnavailable");
      return;
    }
    const uploadId = url.searchParams.get("uploadId");
    const partNumber = url.searchParams.get("partNumber");
    if (request.method === "POST" && url.searchParams.has("uploads")) {
      const id = `fixture-upload-${this.multipartUploads.size + 1}`;
      this.multipartUploads.set(id, {
        key,
        contentType: String(request.headers["content-type"] ?? ""),
        parts: new Map(),
      });
      response.writeHead(200, { "content-type": "application/xml" });
      response.end(
        `<InitiateMultipartUploadResult><Bucket>${BUCKET}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
      );
      return;
    }
    if (request.method === "PUT" && uploadId !== null && partNumber !== null) {
      const session = this.multipartUploads.get(uploadId);
      const number = Number(partNumber);
      if (
        session === undefined ||
        session.key !== key ||
        !Number.isInteger(number)
      ) {
        writeS3Error(response, 404, "NoSuchUpload");
        return;
      }
      const body = await readRequest(request);
      const etag = `"${createHash("md5").update(body).digest("hex")}"`;
      session.parts.set(number, {
        body,
        contentType: session.contentType,
        etag,
      });
      response.writeHead(200, { etag });
      response.end();
      return;
    }
    if (request.method === "POST" && uploadId !== null) {
      const session = this.multipartUploads.get(uploadId);
      if (session === undefined || session.key !== key) {
        writeS3Error(response, 404, "NoSuchUpload");
        return;
      }
      if (this.multipartCompletionConflictKeys.has(key)) {
        writeS3Error(response, 409, "ConditionalRequestConflict");
        return;
      }
      if (this.multipartUnknownConflictKeys.has(key)) {
        writeS3Error(response, 409, "Conflict");
        return;
      }
      if (request.headers["if-none-match"] !== "*" || this.objects.has(key)) {
        writeS3Error(response, 412, "PreconditionFailed");
        return;
      }
      const bodyText = new TextDecoder().decode(await readRequest(request));
      const requested = [...bodyText.matchAll(/<Part>([\s\S]*?)<\/Part>/gu)];
      const bodies = requested.map((match, index) => {
        const content = match[1] ?? "";
        const number = Number(
          content.match(/<PartNumber>(\d+)<\/PartNumber>/u)?.[1],
        );
        const part = session.parts.get(number);
        const etag = content
          .match(/<ETag>([^<]+)<\/ETag>/u)?.[1]
          ?.replaceAll("&quot;", '"');
        if (number !== index + 1 || part === undefined || part.etag !== etag) {
          throw new Error("fixture multipart receipt mismatch");
        }
        return part.body;
      });
      const size = bodies.reduce((total, body) => total + body.byteLength, 0);
      const body = new Uint8Array(size);
      let offset = 0;
      for (const part of bodies) {
        body.set(part, offset);
        offset += part.byteLength;
      }
      this.objects.set(key, { body, contentType: session.contentType });
      this.multipartUploads.delete(uploadId);
      response.writeHead(200, { "content-type": "application/xml" });
      response.end(
        `<CompleteMultipartUploadResult><ETag>"complete"</ETag></CompleteMultipartUploadResult>`,
      );
      return;
    }
    if (request.method === "DELETE" && uploadId !== null) {
      if (this.multipartAbortFailureKeys.has(key)) {
        writeS3Error(response, 503, "ServiceUnavailable");
        return;
      }
      this.multipartUploads.delete(uploadId);
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method === "PUT") {
      await this.handlePut(key, request, response);
      return;
    }
    if (request.method === "HEAD") {
      this.handleHead(key, response);
      return;
    }
    if (request.method === "GET") {
      this.handleGet(key, url, response);
      return;
    }
    if (request.method === "DELETE") {
      if (key === "objects/delete-no-such-key") {
        writeS3Error(response, 404, "NoSuchKey");
        return;
      }
      if (key === "objects/delete-no-such-bucket") {
        writeS3Error(response, 404, "NoSuchBucket");
        return;
      }
      if (key === "objects/delete-generic-404") {
        writeS3Error(response, 404, "UnexpectedNotFound");
        return;
      }
      this.objects.delete(key);
      response.writeHead(204);
      response.end();
      return;
    }
    writeS3Error(response, 405, "MethodNotAllowed");
  }

  private async handlePut(
    key: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (
      request.headers["if-none-match"] === undefined &&
      request.headers["content-type"] === "application/x-filepack-sealed"
    ) {
      this.objects.set(key, {
        body: await readRequest(request),
        contentType: "application/x-filepack-sealed",
      });
      response.writeHead(200, { etag: '"sealed"' });
      response.end();
      return;
    }
    if (
      request.headers["if-none-match"] !== "*" ||
      request.headers["content-type"] !== "text/plain"
    ) {
      writeS3Error(response, 403, "SignatureDoesNotMatch");
      return;
    }
    if (this.objects.has(key)) {
      writeS3Error(response, 412, "PreconditionFailed");
      return;
    }
    this.objects.set(key, {
      body: await readRequest(request),
      contentType: "text/plain",
    });
    response.writeHead(200, { etag: '"fixture"' });
    response.end();
  }

  private handleHead(key: string, response: ServerResponse): void {
    if (key === "objects/aws-not-found") {
      writeS3Error(response, 404, "NotFound");
      return;
    }
    if (key === "objects/no-such-bucket") {
      this.bucketMissing = true;
      writeS3Error(response, 404, "NoSuchBucket");
      return;
    }
    if (key === "objects/generic-404") {
      writeS3Error(response, 404, "UnexpectedNotFound");
      return;
    }
    const object = this.objects.get(key);
    if (object === undefined) {
      writeS3Error(response, 404, "NoSuchKey");
      return;
    }
    response.writeHead(200, {
      "content-length": object.body.byteLength,
      "content-type": object.contentType,
    });
    response.end();
  }

  private handleGet(key: string, url: URL, response: ServerResponse): void {
    const object = this.objects.get(key);
    if (object === undefined) {
      writeS3Error(response, 404, "NoSuchKey");
      return;
    }
    const disposition = url.searchParams.get("response-content-disposition");
    if (disposition === null) {
      writeS3Error(response, 400, "InvalidRequest");
      return;
    }
    response.writeHead(200, {
      "content-disposition": disposition,
      "content-length": object.body.byteLength,
      "content-type": object.contentType,
    });
    response.end(object.body);
  }
}

async function readRequest(request: IncomingMessage): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(new Uint8Array(chunk)));
    request.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    request.on("error", reject);
  });
}

function writeS3Error(
  response: ServerResponse,
  status: number,
  code: string,
): void {
  response.writeHead(status, { "content-type": "application/xml" });
  response.end(`<Error><Code>${code}</Code><Message>${code}</Message></Error>`);
}

function futureExpiry(): string {
  return new Date(Date.now() + 60_000).toISOString();
}
