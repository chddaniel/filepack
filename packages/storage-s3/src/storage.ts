/**
 * Internal S3-compatible ObjectStorage implementation.
 *
 * @module
 */

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  FilepackError,
  type DownloadDelivery,
  type IsoTimestamp,
  type MultipartObjectStorage,
  type MultipartPartInput,
  type ObjectKey,
  type ObjectStorage,
  type PreparedDownload,
  type PreparedUpload,
} from "@filepack/core";

import {
  isConditionalRequestConflict,
  isExplicitNoSuchKey,
  isHeadObjectNotFound,
  isNoSuchUpload,
  isPreconditionFailed,
  storageError,
} from "./errors.js";
import {
  createSigningClient,
  signedUrlTtl,
  SIGNABLE_UPLOAD_HEADERS,
} from "./signing.js";
import {
  validateDownloadDisposition,
  validateBucket,
  validateCompletedParts,
  validateMultipartPartInput,
  validateObjectInput,
  validateObjectKey,
  validateSessionId,
} from "./validation.js";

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
  readonly multipart: MultipartObjectStorage = this;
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
    readonly delivery?: DownloadDelivery;
    readonly expiresAt: IsoTimestamp;
  }): Promise<PreparedDownload> {
    validateObjectKey(input.objectKey);
    validateDownloadDisposition(input.contentDisposition);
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
        delivery: input.delivery ?? "attachment",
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

  async createMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly contentType: string;
  }): Promise<{ readonly sessionId: string }> {
    validateObjectInput(input.objectKey, input.contentType);
    try {
      const result = await this.client.send(
        new CreateMultipartUploadCommand({
          Bucket: this.bucket,
          Key: input.objectKey,
          ContentType: input.contentType,
        }),
      );
      if (result.UploadId === undefined || result.UploadId.length === 0) {
        throw new Error("S3 returned no multipart upload identifier.");
      }
      return { sessionId: result.UploadId };
    } catch (cause) {
      throw storageError(cause);
    }
  }

  async prepareMultipartParts(input: {
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
    readonly parts: readonly MultipartPartInput[];
    readonly expiresAt: IsoTimestamp;
  }): Promise<
    readonly {
      readonly partNumber: number;
      readonly kind: "direct";
      readonly url: string;
      readonly method: "PUT";
      readonly headers: Readonly<Record<string, string>>;
      readonly expiresAt: IsoTimestamp;
    }[]
  > {
    validateObjectKey(input.objectKey);
    validateSessionId(input.sessionId);
    const expiresIn = signedUrlTtl(input.expiresAt);
    try {
      return await Promise.all(
        input.parts.map(async (part) => {
          validateMultipartPartInput(part);
          const url = await getSignedUrl(
            this.signingClient,
            new UploadPartCommand({
              Bucket: this.bucket,
              Key: input.objectKey,
              UploadId: input.sessionId,
              PartNumber: part.partNumber,
            }),
            { expiresIn },
          );
          return {
            partNumber: part.partNumber,
            kind: "direct" as const,
            url,
            method: "PUT" as const,
            headers: {},
            expiresAt: input.expiresAt,
          };
        }),
      );
    } catch (cause) {
      throw storageError(cause);
    }
  }

  async writeMultipartPart(): Promise<{ readonly etag: string }> {
    throw new FilepackError("UPLOAD_CONFLICT");
  }

  async completeMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
    readonly parts: readonly {
      readonly partNumber: number;
      readonly etag: string;
    }[];
  }): Promise<void> {
    validateObjectKey(input.objectKey);
    validateSessionId(input.sessionId);
    validateCompletedParts(input.parts);
    try {
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: input.objectKey,
          UploadId: input.sessionId,
          IfNoneMatch: "*",
          MultipartUpload: {
            Parts: input.parts.map((part) => ({
              PartNumber: part.partNumber,
              ETag: part.etag,
            })),
          },
        }),
      );
    } catch (cause) {
      if (isConditionalRequestConflict(cause)) {
        throw new FilepackError("UPLOAD_ATTEMPT_FAILED", { cause });
      }
      if (isPreconditionFailed(cause)) {
        await this.abortMultipartUpload({
          objectKey: input.objectKey,
          sessionId: input.sessionId,
        });
        return;
      }
      if (isNoSuchUpload(cause)) {
        const existing = await this.inspectObject({
          objectKey: input.objectKey,
        });
        if (existing !== null) {
          return;
        }
      }
      throw storageError(cause);
    }
  }

  async abortMultipartUpload(input: {
    readonly objectKey: ObjectKey;
    readonly sessionId: string;
  }): Promise<void> {
    validateObjectKey(input.objectKey);
    validateSessionId(input.sessionId);
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: input.objectKey,
          UploadId: input.sessionId,
        }),
      );
    } catch (cause) {
      if (isNoSuchUpload(cause)) {
        return;
      }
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
