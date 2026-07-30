import type {
  DownloadBody,
  ObjectStorage,
  PreparedDownload,
  PreparedMultipartPart,
  PreparedUpload,
} from "../object-storage.js";
import {
  assertContract,
  assertContractRejects,
  type AdapterContractCase,
} from "./contract-case.js";

/** Direct upload target narrowed from the ObjectStorage contract. */
export type DirectPreparedUpload = Extract<
  PreparedUpload,
  { readonly kind: "direct" }
>;

/** Direct download target narrowed from the ObjectStorage contract. */
export type DirectPreparedDownload = Extract<
  PreparedDownload,
  { readonly kind: "direct" }
>;

/** Input used by a direct-adapter contract fixture to execute a signed PUT. */
export interface DirectUploadTransferInput {
  /** Adapter instance that prepared the target. */
  readonly storage: ObjectStorage;
  /** Direct target returned by the adapter. */
  readonly target: DirectPreparedUpload;
  /** MIME type signed into the target. */
  readonly contentType: string;
  /** Bytes to upload. */
  readonly body: ReadableStream<Uint8Array>;
}

/** Input used by a direct-adapter contract fixture to execute a signed GET. */
export interface DirectDownloadTransferInput {
  /** Adapter instance that prepared the target. */
  readonly storage: ObjectStorage;
  /** Direct target returned by the adapter. */
  readonly target: DirectPreparedDownload;
}

/** Shared configuration for every ObjectStorage contract variant. */
export interface ObjectStorageContractBaseOptions {
  /** Creates a fresh isolated adapter for each contract case. */
  readonly createStorage: () => ObjectStorage;
}

/** Contract configuration for same-origin capability adapters. */
export interface HandlerObjectStorageContractOptions extends ObjectStorageContractBaseOptions {
  /** Selects same-origin capability assertions. */
  readonly delivery: "handler";
}

/** Contract configuration for direct signed-target adapters. */
export interface DirectObjectStorageContractOptions extends ObjectStorageContractBaseOptions {
  /** Selects direct signed-target assertions. */
  readonly delivery: "direct";
  /** Executes a signed PUT and rejects non-success responses. */
  readonly upload: (input: DirectUploadTransferInput) => Promise<void>;
  /** Executes a signed GET and returns its Web body, or `null` if unavailable. */
  readonly download: (
    input: DirectDownloadTransferInput,
  ) => Promise<DownloadBody | null>;
}

/** Configuration accepted by {@link objectStorageContract}. */
export type ObjectStorageContractOptions =
  | HandlerObjectStorageContractOptions
  | DirectObjectStorageContractOptions;

/** Input used by a multipart contract fixture to transfer one prepared part. */
export interface MultipartPartTransferInput {
  readonly storage: ObjectStorage;
  readonly target: PreparedMultipartPart;
  readonly objectKey: string;
  readonly sessionId: string;
  readonly contentType: string;
  readonly body: ReadableStream<Uint8Array>;
}

/** Configuration accepted by {@link multipartObjectStorageContract}. */
export interface MultipartObjectStorageContractOptions {
  /** Creates a fresh multipart-capable adapter for each contract case. */
  readonly createStorage: () => ObjectStorage;
  /** Executes direct or handler part transfer and returns its ETag. */
  readonly uploadPart: (
    input: MultipartPartTransferInput,
  ) => Promise<{ readonly etag: string }>;
}

/**
 * Creates runner-neutral ObjectStorage contract cases for handler or direct
 * delivery. Test runners should register each returned case independently.
 */
export function objectStorageContract(
  options: ObjectStorageContractOptions,
): readonly AdapterContractCase[] {
  return [
    createTransferCase(options),
    createOnlyAndDeleteCase(options),
    sealCase(options),
    ...(options.delivery === "handler"
      ? handlerCases(options)
      : directCases(options)),
  ];
}

/** Creates runner-neutral provider-native multipart storage contract cases. */
export function multipartObjectStorageContract(
  options: MultipartObjectStorageContractOptions,
): readonly AdapterContractCase[] {
  return [
    {
      name: "multipart upload prepares bound parts and publishes ordered bytes",
      async run() {
        const storage = options.createStorage();
        const multipart = requireMultipart(storage);
        const objectKey = "objects/multipart-contract";
        const firstPartBytes = new Uint8Array(5 * 1024 * 1024);
        firstPartBytes[0] = 1;
        const session = await multipart.createMultipartUpload({
          objectKey,
          contentType: "text/plain",
        });
        const targets = await multipart.prepareMultipartParts({
          objectKey,
          sessionId: session.sessionId,
          parts: [
            { partNumber: 1, expectedSize: firstPartBytes.byteLength },
            { partNumber: 2, expectedSize: 2 },
          ],
          expiresAt: futureExpiry(),
        });
        assertContract(
          targets.length === 2 &&
            targets[0]?.partNumber === 1 &&
            targets[1]?.partNumber === 2,
          "multipart targets must preserve requested part order",
        );
        const first = await options.uploadPart({
          storage,
          target: targets[0] as PreparedMultipartPart,
          objectKey,
          sessionId: session.sessionId,
          contentType: "text/plain",
          body: streamBytes(firstPartBytes),
        });
        const second = await options.uploadPart({
          storage,
          target: targets[1] as PreparedMultipartPart,
          objectKey,
          sessionId: session.sessionId,
          contentType: "text/plain",
          body: streamBytes(new Uint8Array([4, 5])),
        });
        await multipart.completeMultipartUpload({
          objectKey,
          sessionId: session.sessionId,
          parts: [
            { partNumber: 1, etag: first.etag },
            { partNumber: 2, etag: second.etag },
          ],
        });
        const object = await storage.inspectObject({ objectKey });
        assertContract(
          object?.size === firstPartBytes.byteLength + 2 &&
            object.contentType === "text/plain",
          "multipart completion must publish exact final object facts",
        );
      },
    },
    {
      name: "multipart abort is idempotent and removes incomplete authority",
      async run() {
        const storage = options.createStorage();
        const multipart = requireMultipart(storage);
        const objectKey = "objects/multipart-abort";
        const session = await multipart.createMultipartUpload({
          objectKey,
          contentType: "text/plain",
        });
        const [target] = await multipart.prepareMultipartParts({
          objectKey,
          sessionId: session.sessionId,
          parts: [{ partNumber: 1, expectedSize: 1 }],
          expiresAt: futureExpiry(),
        });
        await multipart.abortMultipartUpload({
          objectKey,
          sessionId: session.sessionId,
        });
        await multipart.abortMultipartUpload({
          objectKey,
          sessionId: session.sessionId,
        });
        assertContract(
          target !== undefined,
          "one part target must be prepared",
        );
        await assertContractRejects(
          options.uploadPart({
            storage,
            target,
            objectKey,
            sessionId: session.sessionId,
            contentType: "text/plain",
            body: streamBytes(new Uint8Array([1])),
          }),
          "aborted multipart authority must reject later part publication",
        );
      },
    },
  ];
}

function requireMultipart(storage: ObjectStorage) {
  assertContract(
    storage.multipart !== undefined,
    "multipart contract requires multipart capability",
  );
  return storage.multipart;
}

function sealCase(options: ObjectStorageContractOptions): AdapterContractCase {
  return {
    name: `${options.delivery} seal blocks late upload replay until final deletion`,
    async run() {
      const storage = options.createStorage();
      const replacedKey = "objects/seal-replace";
      const original = await storage.prepareUpload({
        objectKey: replacedKey,
        contentType: "text/plain",
        expiresAt: futureExpiry(),
      });
      await executeUpload(
        options,
        storage,
        original,
        "text/plain",
        streamBytes(new Uint8Array([9, 8, 7])),
      );
      await storage.sealObject({ objectKey: replacedKey });
      assertContract(
        (await storage.inspectObject({ objectKey: replacedKey }))?.size === 0,
        "sealObject must replace existing bytes with a zero-byte marker",
      );

      const objectKey = "objects/sealed";
      const prepared = await storage.prepareUpload({
        objectKey,
        contentType: "text/plain",
        expiresAt: futureExpiry(),
      });
      await storage.sealObject({ objectKey });
      await storage.sealObject({ objectKey });
      await assertContractRejects(
        executeUpload(
          options,
          storage,
          prepared,
          "text/plain",
          streamBytes(new Uint8Array([1, 2, 3])),
        ),
        "a sealed key must reject a still-valid create-only upload",
      );
      const marker = await storage.inspectObject({ objectKey });
      assertContract(
        marker?.size === 0,
        "sealObject must leave a zero-byte marker at the exact key",
      );
      await storage.deleteObject({ objectKey });
      await storage.deleteObject({ objectKey: replacedKey });
      assertContract(
        (await storage.inspectObject({ objectKey })) === null,
        "final deletion must remove the terminal marker",
      );
    },
  };
}

function createTransferCase(
  options: ObjectStorageContractOptions,
): AdapterContractCase {
  return {
    name: `${options.delivery} upload, inspect, and attachment download`,
    async run() {
      const storage = options.createStorage();
      const expiresAt = futureExpiry();
      const upload = await storage.prepareUpload({
        objectKey: "objects/contract-transfer",
        contentType: "text/plain",
        expiresAt,
      });
      await executeUpload(
        options,
        storage,
        upload,
        "text/plain",
        streamBytes(new Uint8Array([1, 2, 3])),
      );
      const inspected = await storage.inspectObject({
        objectKey: "objects/contract-transfer",
      });
      assertContract(
        inspected?.size === 3 && inspected.contentType === "text/plain",
        "inspectObject must return the stored size and content type",
      );

      const download = await storage.prepareDownload({
        objectKey: "objects/contract-transfer",
        contentDisposition: 'attachment; filename="download"',
        expiresAt,
      });
      const opened = await executeDownload(options, storage, download);
      assertContract(opened !== null, "a prepared download must be redeemable");
      assertContract(
        opened.size === 3,
        "download size must match stored bytes",
      );
      assertContract(
        opened.contentType === "text/plain",
        "download content type must match the stored object",
      );
      assertContract(
        bytesEqual(await readStream(opened.body), new Uint8Array([1, 2, 3])),
        "download bytes must match uploaded bytes",
      );
    },
  };
}

function createOnlyAndDeleteCase(
  options: ObjectStorageContractOptions,
): AdapterContractCase {
  return {
    name: `${options.delivery} upload is create-only and delete is idempotent`,
    async run() {
      const storage = options.createStorage();
      const prepared = await storage.prepareUpload({
        objectKey: "objects/create-only",
        contentType: "text/plain",
        expiresAt: futureExpiry(),
      });
      await executeUpload(
        options,
        storage,
        prepared,
        "text/plain",
        streamBytes(new Uint8Array([1])),
      );
      await assertContractRejects(
        executeUpload(
          options,
          storage,
          prepared,
          "text/plain",
          streamBytes(new Uint8Array([2])),
        ),
        "a second PUT must not replace an existing object",
      );
      await storage.deleteObject({ objectKey: "objects/create-only" });
      await storage.deleteObject({ objectKey: "objects/create-only" });
      assertContract(
        (await storage.inspectObject({ objectKey: "objects/create-only" })) ===
          null,
        "deleteObject must leave the object absent",
      );
    },
  };
}

function handlerCases(
  options: HandlerObjectStorageContractOptions,
): readonly AdapterContractCase[] {
  return [
    {
      name: "handler capabilities bind object, MIME type, and expiry",
      async run() {
        const storage = options.createStorage();
        const first = await storage.prepareUpload({
          objectKey: "objects/first",
          contentType: "text/plain",
          expiresAt: futureExpiry(),
        });
        const mismatch = await storage.prepareUpload({
          objectKey: "objects/mismatch",
          contentType: "text/plain",
          expiresAt: futureExpiry(),
        });
        const expired = await storage.prepareUpload({
          objectKey: "objects/expired",
          contentType: "text/plain",
          expiresAt: expiredExpiry(),
        });
        assertContract(
          first.kind === "handler" &&
            mismatch.kind === "handler" &&
            expired.kind === "handler",
          "handler fixture must return handler upload targets",
        );
        await assertContractRejects(
          storage.writeObject({
            capability: mismatch.capability,
            contentType: "application/json",
            body: streamBytes(new Uint8Array([1])),
          }),
          "upload capability must bind the prepared MIME type",
        );
        await assertContractRejects(
          storage.writeObject({
            capability: expired.capability,
            contentType: "text/plain",
            body: streamBytes(new Uint8Array([1])),
          }),
          "expired upload capabilities must be rejected",
        );
        await assertContractRejects(
          storage.writeObject({
            capability: "unknown",
            contentType: "text/plain",
            body: streamBytes(new Uint8Array([1])),
          }),
          "unknown upload capabilities must be rejected",
        );
        await storage.writeObject({
          capability: first.capability,
          contentType: "text/plain",
          body: streamBytes(new Uint8Array([1])),
        });
        assertContract(
          (await storage.inspectObject({ objectKey: "objects/first" }))
            ?.size === 1 &&
            (await storage.inspectObject({ objectKey: "objects/expired" })) ===
              null,
          "upload capability must write only its bound object key",
        );
        assertContract(
          (await storage.openDownload({ capability: "unknown" })) === null,
          "unknown download capabilities must be unavailable",
        );
        const expiredDownload = await storage.prepareDownload({
          objectKey: "objects/first",
          contentDisposition: 'attachment; filename="download"',
          expiresAt: expiredExpiry(),
        });
        assertContract(
          expiredDownload.kind === "handler" &&
            (await storage.openDownload({
              capability: expiredDownload.capability,
            })) === null,
          "expired download capabilities must be unavailable",
        );
      },
    },
  ];
}

function directCases(
  options: DirectObjectStorageContractOptions,
): readonly AdapterContractCase[] {
  return [
    {
      name: "direct upload signs content type, create-only condition, and expiry",
      async run() {
        const storage = options.createStorage();
        const expiresAt = futureExpiry();
        const prepared = await storage.prepareUpload({
          objectKey: "objects/direct-shape",
          contentType: "text/plain",
          expiresAt,
        });
        assertContract(
          prepared.kind === "direct",
          "direct fixture must return a direct upload target",
        );
        assertContract(
          prepared.method === "PUT",
          "direct upload method must be PUT",
        );
        assertContract(
          prepared.url.length > 0,
          "direct upload URL must not be empty",
        );
        assertContract(
          prepared.expiresAt === expiresAt,
          "direct upload expiry must match the requested lifetime",
        );
        const headers = lowerCaseHeaders(prepared.headers);
        assertContract(
          headers["content-type"] === "text/plain",
          "direct upload must sign the prepared content type",
        );
        assertContract(
          headers["if-none-match"] === "*",
          "direct upload must require If-None-Match: *",
        );
        const mismatch = await storage.prepareUpload({
          objectKey: "objects/direct-mismatch",
          contentType: "text/plain",
          expiresAt: futureExpiry(),
        });
        assertContract(
          mismatch.kind === "direct",
          "direct fixture must return direct upload targets",
        );
        await assertContractRejects(
          options.upload({
            storage,
            target: mismatch,
            contentType: "application/json",
            body: streamBytes(new Uint8Array([1])),
          }),
          "direct upload target must bind the signed content type",
        );
        assertContract(
          (await storage.inspectObject({
            objectKey: "objects/direct-mismatch",
          })) === null,
          "rejected direct upload must not create its bound object",
        );
        await options.upload({
          storage,
          target: prepared,
          contentType: "text/plain",
          body: streamBytes(new Uint8Array([1])),
        });

        const download = await storage.prepareDownload({
          objectKey: "objects/direct-shape",
          contentDisposition: 'attachment; filename="download"',
          expiresAt,
        });
        assertContract(
          download.kind === "direct",
          "direct fixture must return a direct download target",
        );
        assertContract(
          download.method === "GET",
          "direct download method must be GET",
        );
        assertContract(
          download.expiresAt === expiresAt,
          "direct download expiry must match the requested lifetime",
        );
      },
    },
  ];
}

async function executeUpload(
  options: ObjectStorageContractOptions,
  storage: ObjectStorage,
  target: PreparedUpload,
  contentType: string,
  body: ReadableStream<Uint8Array>,
): Promise<void> {
  if (options.delivery === "handler") {
    assertContract(
      target.kind === "handler",
      "handler fixture must return handler upload targets",
    );
    await storage.writeObject({
      capability: target.capability,
      contentType,
      body,
    });
    return;
  }
  assertContract(
    target.kind === "direct",
    "direct fixture must return direct upload targets",
  );
  await options.upload({ storage, target, contentType, body });
}

async function executeDownload(
  options: ObjectStorageContractOptions,
  storage: ObjectStorage,
  target: PreparedDownload,
): Promise<DownloadBody | null> {
  if (options.delivery === "handler") {
    assertContract(
      target.kind === "handler",
      "handler fixture must return handler download targets",
    );
    return storage.openDownload({ capability: target.capability });
  }
  assertContract(
    target.kind === "direct",
    "direct fixture must return direct download targets",
  );
  return options.download({ storage, target });
}

function lowerCaseHeaders(
  headers: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    normalized[name.toLowerCase()] = value;
  }
  return normalized;
}

function streamBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function readStream(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = stream.getReader();
  while (true) {
    const result = await reader.read();
    if (result.done) {
      break;
    }
    chunks.push(result.value);
    size += result.value.byteLength;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index])
  );
}

function futureExpiry(): string {
  return new Date(Date.now() + 60_000).toISOString();
}

function expiredExpiry(): string {
  return new Date(Date.now() - 60_000).toISOString();
}
