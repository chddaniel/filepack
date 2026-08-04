import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  DownloadBody,
  InspectedObject,
  ObjectStorage,
  PreparedDownload,
  PreparedUpload,
} from "@filepack/core";
import { createFilepack, route } from "@filepack/core";
import { memoryAdapter } from "@filepack/adapter-memory";
import { localAdapter } from "@filepack/storage-local";
import { afterEach, describe, expect, it } from "vitest";
import { createFilepackClient } from "../src/index.js";

interface PutResponse {
  readonly status: number;
  readonly headers?: HeadersInit;
}

class EventHub {
  readonly #listeners = new Map<string, Set<(event: Event) => void>>();

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
  ): void {
    const callback =
      typeof listener === "function"
        ? listener
        : (event: Event) => {
            listener.handleEvent(event);
          };
    const listeners = this.#listeners.get(type) ?? new Set();
    listeners.add(callback);
    this.#listeners.set(type, listeners);
  }

  dispatch(type: string): void {
    for (const listener of this.#listeners.get(type) ?? []) {
      listener(new Event(type));
    }
  }
}

class BridgeXhr extends EventHub {
  readonly upload = new EventHub();
  readonly #put: (
    url: string,
    headers: Headers,
    body: Blob,
  ) => Promise<PutResponse>;
  readonly #requestHeaders = new Headers();
  #responseHeaders = new Headers();
  #url = "";
  status = 0;

  constructor(
    put: (url: string, headers: Headers, body: Blob) => Promise<PutResponse>,
  ) {
    super();
    this.#put = put;
  }

  open(_method: string, url: string): void {
    this.#url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.#requestHeaders.set(name, value);
  }

  send(body: Blob): void {
    void this.#put(this.#url, this.#requestHeaders, body).then(
      (response) => {
        this.status = response.status;
        this.#responseHeaders = new Headers(response.headers);
        this.dispatch("load");
      },
      () => {
        this.dispatch("error");
      },
    );
  }

  abort(): void {
    this.dispatch("abort");
  }

  getResponseHeader(name: string): string | null {
    return this.#responseHeaders.get(name);
  }
}

class DirectStorage implements ObjectStorage {
  readonly objects = new Map<
    string,
    { readonly bytes: Uint8Array; readonly contentType: string }
  >();

  async prepareUpload(input: {
    readonly objectKey: string;
    readonly contentType: string;
    readonly expiresAt: string;
  }): Promise<PreparedUpload> {
    return {
      kind: "direct",
      url: `https://s3.test/${encodeURIComponent(input.objectKey)}`,
      method: "PUT",
      headers: {
        "content-type": input.contentType,
        "if-none-match": "*",
      },
      expiresAt: input.expiresAt,
    };
  }

  async writeObject(): Promise<void> {
    throw new Error("Direct storage does not proxy uploads.");
  }

  async inspectObject(input: {
    readonly objectKey: string;
  }): Promise<InspectedObject | null> {
    const object = this.objects.get(input.objectKey);
    return object === undefined
      ? null
      : { size: object.bytes.byteLength, contentType: object.contentType };
  }

  async prepareDownload(input: {
    readonly objectKey: string;
    readonly contentDisposition: string;
    readonly delivery?: "attachment" | "inline";
    readonly expiresAt: string;
  }): Promise<PreparedDownload> {
    return {
      kind: "direct",
      url: `https://s3.test/${encodeURIComponent(input.objectKey)}`,
      method: "GET",
      delivery: input.delivery ?? "attachment",
      expiresAt: input.expiresAt,
    };
  }

  async openDownload(): Promise<DownloadBody | null> {
    return null;
  }

  async sealObject(input: { readonly objectKey: string }): Promise<void> {
    this.objects.set(input.objectKey, {
      bytes: new Uint8Array(),
      contentType: "application/octet-stream",
    });
  }

  async deleteObject(input: { readonly objectKey: string }): Promise<void> {
    this.objects.delete(input.objectKey);
  }
}

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("same Filepack client flow", () => {
  it("uploads through real handler-local and direct S3-compatible targets", async () => {
    const localDirectory = await mkdtemp(join(tmpdir(), "filepack-client-"));
    temporaryDirectories.push(localDirectory);

    const localStorage = localAdapter({ directory: localDirectory });
    const localApi = filepack(localStorage);
    const localHandler = localApi.handler({ auth: () => ({ id: "owner-1" }) });
    const localClient = createFilepackClient<typeof routes>({
      controlFetch: controlFetch(localHandler.fetch),
      xhrFactory: () =>
        new BridgeXhr(async (url, headers, body) => {
          const response = await localHandler.PUT(
            new Request(new URL(url, "https://app.test"), {
              method: "PUT",
              headers,
              body,
            }),
          );
          return { status: response.status, headers: response.headers };
        }) as unknown as XMLHttpRequest,
    });

    const directStorage = new DirectStorage();
    const directApi = filepack(directStorage);
    const directHandler = directApi.handler({
      auth: () => ({ id: "owner-1" }),
    });
    const directClient = createFilepackClient<typeof routes>({
      controlFetch: controlFetch(directHandler.fetch),
      xhrFactory: () =>
        new BridgeXhr(async (url, headers, body) => {
          const objectKey = decodeURIComponent(new URL(url).pathname.slice(1));
          if (
            headers.get("if-none-match") !== "*" ||
            directStorage.objects.has(objectKey)
          ) {
            return { status: 412 };
          }
          directStorage.objects.set(objectKey, {
            bytes: new Uint8Array(await body.arrayBuffer()),
            contentType: headers.get("content-type") ?? "",
          });
          return { status: 200 };
        }) as unknown as XMLHttpRequest,
    });

    const [localResult, directResult] = await Promise.all([
      upload(localClient),
      upload(directClient),
    ]);

    expect(localResult?.status).toBe("completed");
    expect(directResult?.status).toBe("completed");
    expect(directStorage.objects.size).toBe(1);
  });
});

const routes = {
  documents: route({
    accepts: ["application/pdf"],
    maxFileSize: 100,
    maxFileCount: 1,
  }),
} as const;

function filepack(storage: ObjectStorage) {
  return createFilepack({
    routes,
    storage,
    records: memoryAdapter(),
    multipart: false,
  });
}

function upload(
  client: ReturnType<typeof createFilepackClient<typeof routes>>,
) {
  return client
    .upload({
      route: "documents",
      files: [
        {
          blob: new Blob([new Uint8Array([1, 2, 3, 4])], {
            type: "application/pdf",
          }),
          name: "report.pdf",
        },
      ],
    })
    .result.then((results) => results[0]);
}

function controlFetch(
  handler: (request: Request) => Promise<Response>,
): typeof fetch {
  return (input, init) =>
    handler(new Request(new URL(String(input), "https://app.test"), init));
}
