import { createServer, type Server } from "node:http";
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteBucketCorsCommand,
  DeleteObjectCommand,
  PutBucketCorsCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { s3Adapter } from "../src/index.js";

interface BrowserPutInput {
  readonly body: readonly number[];
  readonly headers: Readonly<Record<string, string>>;
  readonly method: "PUT";
  readonly url: string;
}

interface BrowserPutResult {
  readonly etag: string | null;
  readonly status: number;
}

const enabled = process.env.FILEPACK_S3_BROWSER_INTEGRATION === "1";
const describeBrowser = enabled ? describe.sequential : describe.skip;
const bucket = "filepack-browser-integration";
const singleKey = "objects/browser-single";
const multipartKey = "objects/browser-multipart";

let browser: Browser;
let client: S3Client;
let page: Page;
let originServer: Server;

describeBrowser("real browser S3-compatible CORS", () => {
  beforeAll(async () => {
    client = new S3Client({
      region: process.env.FILEPACK_S3_REGION ?? "us-east-1",
      endpoint: requiredEnvironment("FILEPACK_S3_ENDPOINT"),
      forcePathStyle: true,
      credentials: {
        accessKeyId: requiredEnvironment("FILEPACK_S3_ACCESS_KEY_ID"),
        secretAccessKey: requiredEnvironment("FILEPACK_S3_SECRET_ACCESS_KEY"),
      },
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
    await client.send(new CreateBucketCommand({ Bucket: bucket }));

    originServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<!doctype html><title>Filepack browser CORS proof</title>");
    });
    const origin = await listen(originServer);
    await client.send(
      new PutBucketCorsCommand({
        Bucket: bucket,
        CORSConfiguration: {
          CORSRules: [
            {
              AllowedOrigins: [origin],
              AllowedMethods: ["PUT"],
              AllowedHeaders: ["Content-Type", "If-None-Match"],
              ExposeHeaders: ["ETag"],
              MaxAgeSeconds: 300,
            },
          ],
        },
      }),
    );
    browser = await chromium.launch({ headless: true });
    page = await browser.newPage();
    await page.goto(origin);
  });

  afterAll(async () => {
    await browser?.close();
    await close(originServer);
    if (client !== undefined) {
      await Promise.all(
        [singleKey, multipartKey].map((Key) =>
          client.send(new DeleteObjectCommand({ Bucket: bucket, Key })),
        ),
      );
      await client.send(new DeleteBucketCorsCommand({ Bucket: bucket }));
      await client.send(new DeleteBucketCommand({ Bucket: bucket }));
      client.destroy();
    }
  });

  it("uploads single and multipart bytes cross-origin and exposes ETag", async () => {
    const storage = s3Adapter({ client, bucket });
    const single = await storage.prepareUpload({
      objectKey: singleKey,
      contentType: "application/octet-stream",
      expiresAt: futureExpiry(),
    });
    expect(single.kind).toBe("direct");
    if (single.kind !== "direct") {
      throw new Error("Expected direct single upload target.");
    }

    const singleResult = await browserPut(page, {
      body: [1, 2, 3],
      headers: single.headers,
      method: single.method,
      url: single.url,
    });
    expect(singleResult.status).toBe(200);
    await expect(
      storage.inspectObject({ objectKey: singleKey }),
    ).resolves.toEqual({ size: 3, contentType: "application/octet-stream" });

    if (storage.multipart === undefined) {
      throw new Error("Expected multipart storage capability.");
    }
    const session = await storage.multipart.createMultipartUpload({
      objectKey: multipartKey,
      contentType: "application/octet-stream",
    });
    const [part] = await storage.multipart.prepareMultipartParts({
      objectKey: multipartKey,
      sessionId: session.sessionId,
      parts: [{ partNumber: 1, expectedSize: 4 }],
      expiresAt: futureExpiry(),
    });
    if (part?.kind !== "direct") {
      throw new Error("Expected direct multipart part target.");
    }
    const multipartResult = await browserPut(page, {
      body: [4, 5, 6, 7],
      headers: part.headers,
      method: part.method,
      url: part.url,
    });
    expect(multipartResult.status).toBe(200);
    expect(multipartResult.etag).toMatch(/^"[a-f0-9]+"$/i);

    await storage.multipart.completeMultipartUpload({
      objectKey: multipartKey,
      sessionId: session.sessionId,
      parts: [{ partNumber: 1, etag: multipartResult.etag ?? "" }],
    });
    await expect(
      storage.inspectObject({ objectKey: multipartKey }),
    ).resolves.toEqual({ size: 4, contentType: "application/octet-stream" });
  });
});

async function browserPut(
  targetPage: Page,
  input: BrowserPutInput,
): Promise<BrowserPutResult> {
  return targetPage.evaluate<BrowserPutResult, BrowserPutInput>(
    (request) =>
      new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(request.method, request.url);
        for (const [name, value] of Object.entries(request.headers)) {
          xhr.setRequestHeader(name, value);
        }
        xhr.addEventListener("load", () => {
          resolve({
            status: xhr.status,
            etag: xhr.getResponseHeader("ETag"),
          });
        });
        xhr.addEventListener("error", () => {
          reject(new Error("Cross-origin XMLHttpRequest failed."));
        });
        xhr.send(new Uint8Array(request.body));
      }),
    input,
  );
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Browser origin server did not expose a TCP port."));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server | undefined): Promise<void> {
  if (server === undefined) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
      } else {
        reject(error);
      }
    });
  });
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is required for browser CORS integration tests.`);
  }
  return value;
}

function futureExpiry(): string {
  return new Date(Date.now() + 60_000).toISOString();
}
