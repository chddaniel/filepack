import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { ObjectStorage } from "@filepack/core";
import { describe, expect, it } from "vitest";

import { s3Adapter } from "../src/index.js";

interface ProviderFixture {
  readonly client: S3Client;
  readonly bucket: string;
}

const aws = providerFixture("AWS");
const r2 = providerFixture("R2");

runProviderProof("AWS S3", aws);
runProviderProof("Cloudflare R2", r2);

function runProviderProof(name: string, fixture: ProviderFixture | null): void {
  const providerDescribe =
    fixture === null ? describe.skip : describe.sequential;
  providerDescribe(`${name} multipart conditional completion`, () => {
    it("publishes a new object and cannot replace an existing key", async () => {
      if (fixture === null) {
        throw new Error("provider fixture is unavailable");
      }
      const storage = s3Adapter({
        client: fixture.client,
        bucket: fixture.bucket,
      });
      const prefix = `filepack-provider-proof/${crypto.randomUUID()}`;
      const successKey = `${prefix}/success`;
      const conflictKey = `${prefix}/conflict`;
      try {
        await uploadOnePart(storage, successKey, new Uint8Array([1, 2, 3]));
        await expect(
          storage.inspectObject({ objectKey: successKey }),
        ).resolves.toMatchObject({ size: 3 });

        await fixture.client.send(
          new PutObjectCommand({
            Bucket: fixture.bucket,
            Key: conflictKey,
            Body: new Uint8Array([9]),
            ContentType: "application/octet-stream",
          }),
        );
        await uploadOnePart(storage, conflictKey, new Uint8Array([4, 5]));
        await expect(
          storage.inspectObject({ objectKey: conflictKey }),
        ).resolves.toMatchObject({ size: 1 });
      } finally {
        await Promise.all(
          [successKey, conflictKey].map((Key) =>
            fixture.client.send(
              new DeleteObjectCommand({ Bucket: fixture.bucket, Key }),
            ),
          ),
        );
        fixture.client.destroy();
      }
    });
  });
}

async function uploadOnePart(
  storage: ObjectStorage,
  objectKey: string,
  bytes: Uint8Array,
): Promise<void> {
  if (storage.multipart === undefined) {
    throw new Error("multipart capability is unavailable");
  }
  const session = await storage.multipart.createMultipartUpload({
    objectKey,
    contentType: "application/octet-stream",
  });
  const [target] = await storage.multipart.prepareMultipartParts({
    objectKey,
    sessionId: session.sessionId,
    parts: [{ partNumber: 1, expectedSize: bytes.byteLength }],
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  if (target?.kind !== "direct") {
    throw new Error("expected direct provider part target");
  }
  const response = await fetch(target.url, {
    method: target.method,
    headers: target.headers,
    body: new Uint8Array(bytes).buffer,
  });
  const etag = response.headers.get("etag");
  if (!response.ok || etag === null) {
    throw new Error(`provider part upload failed with ${response.status}`);
  }
  await storage.multipart.completeMultipartUpload({
    objectKey,
    sessionId: session.sessionId,
    parts: [{ partNumber: 1, etag }],
  });
  await storage.multipart.abortMultipartUpload({
    objectKey,
    sessionId: session.sessionId,
  });
}

function providerFixture(prefix: "AWS" | "R2"): ProviderFixture | null {
  if (process.env[`FILEPACK_${prefix}_INTEGRATION`] !== "1") {
    return null;
  }
  const bucket = requiredEnvironment(`FILEPACK_${prefix}_BUCKET`);
  if (prefix === "AWS") {
    return {
      bucket,
      client: new S3Client({
        region: requiredEnvironment("FILEPACK_AWS_REGION"),
        credentials: {
          accessKeyId: requiredEnvironment("FILEPACK_AWS_ACCESS_KEY_ID"),
          secretAccessKey: requiredEnvironment(
            "FILEPACK_AWS_SECRET_ACCESS_KEY",
          ),
        },
        requestChecksumCalculation: "WHEN_REQUIRED",
      }),
    };
  }
  const accountId = requiredEnvironment("FILEPACK_R2_ACCOUNT_ID");
  return {
    bucket,
    client: new S3Client({
      region: "auto",
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: requiredEnvironment("FILEPACK_R2_ACCESS_KEY_ID"),
        secretAccessKey: requiredEnvironment("FILEPACK_R2_SECRET_ACCESS_KEY"),
      },
      requestChecksumCalculation: "WHEN_REQUIRED",
    }),
  };
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is required.`);
  }
  return value;
}
