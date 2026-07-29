/**
 * `@filepack/storage-s3` — direct S3-compatible ObjectStorage for AWS S3 and
 * Cloudflare R2.
 *
 * @module
 */

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  FilepackError,
  isFilepackError,
  type IsoTimestamp,
  type ObjectKey,
  type ObjectStorage,
  type PreparedDownload,
  type PreparedUpload,
} from "@filepack/core";

const MAX_SIGNED_URL_TTL_SECONDS = 604_800;
const SIGNABLE_UPLOAD_HEADERS = new Set(["content-type", "if-none-match"]);
const SEALED_CONTENT_TYPE = "application/x-filepack-sealed";

/** Configuration for {@link s3Adapter}. */
export interface S3AdapterOptions {
  /** Host-configured AWS SDK client, including endpoint and credentials. */
  readonly client: S3Client;
  /** Existing private bucket used for Filepack objects. */
  readonly bucket: string;
}

/** Static Cloudflare R2 S3 API credentials. */
export interface R2Credentials {
  /** Cloudflare R2 access key identifier. */
  readonly accessKeyId: string;
  /** Cloudflare R2 secret access key. */
  readonly secretAccessKey: string;
}

/** Configuration for {@link r2Adapter}. */
export interface R2AdapterOptions {
  /** 32-character Cloudflare account identifier for the default jurisdiction. */
  readonly accountId: string;
  /** Existing private R2 bucket used for Filepack objects. */
  readonly bucket: string;
  /** Cloudflare R2 S3 API credentials retained on the server. */
  readonly credentials: R2Credentials;
}

class S3Storage implements ObjectStorage {
  private readonly signingClient: S3Client;

  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {
    this.signingClient = createSigningClient(client);
  }

  async prepareUpload(input: {
    readonly objectKey: ObjectKey;
    readonly contentType: string;
    readonly expiresAt: IsoTimestamp;
  }): Promise<PreparedUpload> {
    validateObjectInput(input.objectKey, input.contentType);
    const expiresIn = signedUrlTtl(input.expiresAt);
    try {
      const url = await getSignedUrl(
        this.signingClient,
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: input.objectKey,
          ContentType: input.contentType,
          IfNoneMatch: "*",
        }),
        {
          expiresIn,
          signableHeaders: SIGNABLE_UPLOAD_HEADERS,
        },
      );
      return {
        kind: "direct",
        url,
        method: "PUT",
        headers: {
          "content-type": input.contentType,
          "if-none-match": "*",
        },
        expiresAt: input.expiresAt,
      };
    } catch (cause) {
      throw storageError(cause);
    }
  }

  async writeObject(): Promise<void> {
    throw new FilepackError("UPLOAD_CONFLICT");
  }

  async inspectObject(input: { readonly objectKey: ObjectKey }): Promise<{
    readonly size: number;
    readonly contentType: string | null;
  } | null> {
    validateObjectKey(input.objectKey);
    try {
      const result = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: input.objectKey,
        }),
      );
      if (
        result.ContentLength === undefined ||
        !Number.isSafeInteger(result.ContentLength) ||
        result.ContentLength < 0
      ) {
        throw new Error("S3 returned an invalid object size.");
      }
      return {
        size: result.ContentLength,
        contentType: result.ContentType ?? null,
      };
    } catch (cause) {
      if (isExplicitNoSuchKey(cause)) {
        return null;
      }
      if (isHeadObjectNotFound(cause)) {
        try {
          await this.client.send(
            new HeadBucketCommand({ Bucket: this.bucket }),
          );
          return null;
        } catch (bucketCause) {
          throw storageError(
            new AggregateError(
              [cause, bucketCause],
              "S3 could not prove that the bucket exists.",
            ),
          );
        }
      }
      throw storageError(cause);
    }
  }

  async prepareDownload(input: {
    readonly objectKey: ObjectKey;
    readonly contentDisposition: string;
    readonly expiresAt: IsoTimestamp;
  }): Promise<PreparedDownload> {
    validateObjectKey(input.objectKey);
    validateAttachmentDisposition(input.contentDisposition);
    const expiresIn = signedUrlTtl(input.expiresAt);
    try {
      const url = await getSignedUrl(
        this.signingClient,
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: input.objectKey,
          ResponseContentDisposition: input.contentDisposition,
        }),
        { expiresIn },
      );
      return {
        kind: "direct",
        url,
        method: "GET",
        expiresAt: input.expiresAt,
      };
    } catch (cause) {
      throw storageError(cause);
    }
  }

  async openDownload(): Promise<null> {
    return null;
  }

  async deleteObject(input: { readonly objectKey: ObjectKey }): Promise<void> {
    validateObjectKey(input.objectKey);
    try {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: input.objectKey,
        }),
      );
    } catch (cause) {
      if (isExplicitNoSuchKey(cause)) {
        return;
      }
      throw storageError(cause);
    }
  }

  async sealObject(input: { readonly objectKey: ObjectKey }): Promise<void> {
    validateObjectKey(input.objectKey);
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: input.objectKey,
          Body: new Uint8Array(),
          ContentType: SEALED_CONTENT_TYPE,
        }),
      );
    } catch (cause) {
      throw storageError(cause);
    }
  }
}

/** Creates direct object storage from a host-configured AWS SDK S3 client. */
export function s3Adapter(options: S3AdapterOptions): ObjectStorage {
  validateBucket(options.bucket);
  return new S3Storage(options.client, options.bucket);
}

/**
 * Creates direct Cloudflare R2 storage through the shared S3-compatible
 * implementation.
 */
export function r2Adapter(options: R2AdapterOptions): ObjectStorage {
  validateBucket(options.bucket);
  if (
    !/^[a-f0-9]{32}$/iu.test(options.accountId) ||
    options.credentials.accessKeyId.length === 0 ||
    options.credentials.secretAccessKey.length === 0
  ) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  const client = new S3Client({
    region: "auto",
    endpoint: `https://${options.accountId}.r2.cloudflarestorage.com`,
    credentials: options.credentials,
    requestChecksumCalculation: "WHEN_REQUIRED",
  });
  return s3Adapter({ client, bucket: options.bucket });
}

function validateBucket(bucket: string): void {
  if (bucket.trim().length === 0 || /[\r\n\0]/u.test(bucket)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}

function validateObjectInput(objectKey: ObjectKey, contentType: string): void {
  validateObjectKey(objectKey);
  if (contentType.length === 0 || /[\r\n\0]/u.test(contentType)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}

function validateObjectKey(objectKey: ObjectKey): void {
  if (objectKey.length === 0 || objectKey.includes("\0")) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}

function validateAttachmentDisposition(value: string): void {
  if (!/^attachment(?:;|$)/iu.test(value) || /[\r\n\0]/u.test(value)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
}

function signedUrlTtl(expiresAt: IsoTimestamp): number {
  const milliseconds = Date.parse(expiresAt);
  const expiresIn = Math.ceil((milliseconds - Date.now()) / 1_000);
  if (
    !Number.isFinite(milliseconds) ||
    expiresIn < 1 ||
    expiresIn > MAX_SIGNED_URL_TTL_SECONDS
  ) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  return expiresIn;
}

function createSigningClient(client: S3Client): S3Client {
  // `config` is the SDK's public resolved configuration. These two resolved
  // providers cannot be passed back as client input and do not affect offline
  // presigning; every other host option is retained.
  const { retryStrategy, serviceConfiguredEndpoint, ...config } = client.config;
  void retryStrategy;
  void serviceConfiguredEndpoint;
  return new S3Client({
    ...config,
    requestChecksumCalculation: "WHEN_REQUIRED",
  });
}

function s3Error(cause: unknown): {
  readonly name?: unknown;
  readonly Code?: unknown;
  readonly $metadata?: { readonly httpStatusCode?: unknown };
} | null {
  if (typeof cause !== "object" || cause === null) {
    return null;
  }
  return cause as {
    readonly name?: unknown;
    readonly Code?: unknown;
    readonly $metadata?: { readonly httpStatusCode?: unknown };
  };
}

function isExplicitNoSuchKey(cause: unknown): boolean {
  const error = s3Error(cause);
  return error?.name === "NoSuchKey" || error?.Code === "NoSuchKey";
}

function isHeadObjectNotFound(cause: unknown): boolean {
  const error = s3Error(cause);
  return error?.name === "NotFound" && error.$metadata?.httpStatusCode === 404;
}

function storageError(cause: unknown): FilepackError {
  return isFilepackError(cause)
    ? cause
    : new FilepackError("STORAGE_UNAVAILABLE", { cause });
}
