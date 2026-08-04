import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type {
  DirectDownloadTransferInput,
  DirectUploadTransferInput,
  MultipartPartTransferInput,
} from "@filepack/core/testing";
import {
  multipartObjectStorageContract,
  objectStorageContract,
} from "@filepack/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { s3Adapter } from "../src/index.js";

const enabled = process.env.FILEPACK_S3_INTEGRATION === "1";
const describeMinio = enabled ? describe.sequential : describe.skip;
const bucket = "filepack-integration";
const knownKeys = [
  "objects/contract-transfer",
  "objects/create-only",
  "objects/sealed",
  "objects/seal-replace",
  "objects/direct-shape",
  "objects/direct-mismatch",
  "objects/integration-precondition",
  "objects/integration-download",
  "objects/multipart-contract",
  "objects/multipart-abort",
] as const;

let client: S3Client;

describeMinio("real S3-compatible signed transfer", () => {
  beforeAll(async () => {
    const endpoint = requiredEnvironment("FILEPACK_S3_ENDPOINT");
    client = new S3Client({
      region: process.env.FILEPACK_S3_REGION ?? "us-east-1",
      endpoint,
      forcePathStyle: true,
      credentials: {
        accessKeyId: requiredEnvironment("FILEPACK_S3_ACCESS_KEY_ID"),
        secretAccessKey: requiredEnvironment("FILEPACK_S3_SECRET_ACCESS_KEY"),
      },
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  });

  afterAll(async () => {
    await Promise.all(
      knownKeys.map((Key) =>
        client.send(new DeleteObjectCommand({ Bucket: bucket, Key })),
      ),
    );
    await client.send(new DeleteBucketCommand({ Bucket: bucket }));
    client.destroy();
  });

  for (const contractCase of objectStorageContract({
    delivery: "direct",
    createStorage: () => s3Adapter({ client, bucket }),
    upload: executeUpload,
    download: executeDownload,
  })) {
    it(contractCase.name, contractCase.run);
  }
  for (const contractCase of multipartObjectStorageContract({
    createStorage: () => s3Adapter({ client, bucket }),
    uploadPart: executeMultipartPart,
  })) {
    it(contractCase.name, contractCase.run);
  }

  it("returns 412 for a second signed create-only PUT", async () => {
    const storage = s3Adapter({ client, bucket });
    const target = await storage.prepareUpload({
      objectKey: "objects/integration-precondition",
      contentType: "text/plain",
      expiresAt: futureExpiry(),
    });
    expect(target.kind).toBe("direct");
    if (target.kind === "direct") {
      const first = await fetch(target.url, {
        method: target.method,
        headers: target.headers,
        body: new Uint8Array([1]),
      });
      const second = await fetch(target.url, {
        method: target.method,
        headers: target.headers,
        body: new Uint8Array([2]),
      });
      expect(first.status).toBe(200);
      expect(second.status).toBe(412);
      const downloaded = await signedDownload(storage, target.expiresAt);
      expect([...downloaded]).toEqual([1]);
    }
  });

  it("forces attachment disposition through the signed GET", async () => {
    const storage = s3Adapter({ client, bucket });
    const upload = await storage.prepareUpload({
      objectKey: "objects/integration-download",
      contentType: "text/plain",
      expiresAt: futureExpiry(),
    });
    expect(upload.kind).toBe("direct");
    if (upload.kind !== "direct") {
      return;
    }
    await executeUpload({
      storage,
      target: upload,
      contentType: "text/plain",
      body: streamBytes(new Uint8Array([7])),
    });
    const download = await storage.prepareDownload({
      objectKey: "objects/integration-download",
      contentDisposition: 'attachment; filename="safe.txt"',
      expiresAt: futureExpiry(),
    });
    expect(download.kind).toBe("direct");
    if (download.kind === "direct") {
      const response = await fetch(download.url);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-disposition")).toBe(
        'attachment; filename="safe.txt"',
      );
      expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([7]);
    }
  });
});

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
    throw new Error(`S3 integration upload failed with ${response.status}.`);
  }
}

async function executeMultipartPart(
  input: MultipartPartTransferInput,
): Promise<{ readonly etag: string }> {
  if (input.target.kind !== "direct") {
    throw new Error("Expected a direct multipart target.");
  }
  const response = await fetch(input.target.url, {
    method: input.target.method,
    headers: input.target.headers,
    body: await new Response(input.body).arrayBuffer(),
  });
  const etag = response.headers.get("etag");
  if (!response.ok || etag === null) {
    throw new Error(`Multipart part upload failed with ${response.status}.`);
  }
  return { etag };
}

async function executeDownload(input: DirectDownloadTransferInput) {
  const response = await fetch(input.target.url);
  if (!response.ok || response.body === null) {
    return null;
  }
  return {
    body: response.body,
    size: Number(response.headers.get("content-length")),
    contentType: response.headers.get("content-type"),
    delivery: input.target.delivery,
  };
}

async function signedDownload(
  storage: ReturnType<typeof s3Adapter>,
  expiresAt: string,
): Promise<Uint8Array> {
  const target = await storage.prepareDownload({
    objectKey: "objects/integration-precondition",
    contentDisposition: 'attachment; filename="winner"',
    expiresAt,
  });
  if (target.kind !== "direct") {
    throw new Error("Expected direct download target.");
  }
  const response = await fetch(target.url);
  if (!response.ok) {
    throw new Error(`S3 integration download failed with ${response.status}.`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

function streamBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is required for S3 integration tests.`);
  }
  return value;
}

function futureExpiry(): string {
  return new Date(Date.now() + 60_000).toISOString();
}
