import type { UploadRoute } from "@filepack/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFilepackClient } from "./client.js";

type TestRouter = {
  readonly large: UploadRoute<StandardSchemaV1<undefined, undefined>>;
};

interface XhrBehavior {
  readonly manual?: boolean;
  readonly missingEtag?: boolean;
  readonly status?: number;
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

  dispatch(type: string, event: Event = new Event(type)): void {
    for (const listener of this.#listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

class MultipartXhr extends EventHub {
  readonly upload = new EventHub();
  readonly headers = new Headers();
  readonly behavior: XhrBehavior;
  readonly harness: XhrHarness;
  status = 0;
  url = "";
  body?: Blob;
  aborted = false;
  #active = false;

  constructor(harness: XhrHarness, behavior: XhrBehavior) {
    super();
    this.harness = harness;
    this.behavior = behavior;
  }

  open(_method: string, url: string): void {
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }

  send(body: Blob): void {
    this.body = body;
    this.#active = true;
    this.harness.started();
    if (this.behavior.manual === true) {
      return;
    }
    queueMicrotask(() => {
      if (!this.aborted) {
        this.load(this.behavior.status ?? 204);
      }
    });
  }

  abort(): void {
    this.aborted = true;
    this.finishActive();
    this.dispatch("abort");
  }

  load(status = 204): void {
    this.status = status;
    this.finishActive();
    this.dispatch("load");
  }

  getResponseHeader(name: string): string | null {
    if (name.toLowerCase() !== "etag" || this.behavior.missingEtag === true) {
      return null;
    }
    return `"etag-${partNumberFromUrl(this.url)}"`;
  }

  finishActive(): void {
    if (this.#active) {
      this.#active = false;
      this.harness.finished();
    }
  }
}

class XhrHarness {
  readonly instances: MultipartXhr[] = [];
  readonly #behaviors: XhrBehavior[];
  active = 0;
  maxActive = 0;

  constructor(behaviors: readonly XhrBehavior[] = []) {
    this.#behaviors = [...behaviors];
  }

  factory = (): XMLHttpRequest => {
    const xhr = new MultipartXhr(this, this.#behaviors.shift() ?? {});
    this.instances.push(xhr);
    return xhr as unknown as XMLHttpRequest;
  };

  started(): void {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
  }

  finished(): void {
    this.active -= 1;
  }
}

interface ServerOptions {
  readonly size?: number;
  readonly partSize?: number;
  readonly partCount?: number;
  readonly completed?: readonly number[];
  readonly terminal?: "failed" | "aborted" | "expired";
  readonly recordFailuresAfterPersist?: number;
  readonly planCount?: number;
}

class MultipartServer {
  readonly size: number;
  readonly partSize: number;
  readonly partCount: number;
  readonly completed = new Set<number>();
  readonly terminal?: "failed" | "aborted" | "expired";
  readonly prepareBatches: number[][] = [];
  readonly recordBatches: {
    readonly partNumber: number;
    readonly etag: string;
  }[][] = [];
  readonly calls: { readonly url: string; readonly init: RequestInit }[] = [];
  readonly planCount: number;
  recordFailuresRemaining: number;

  constructor(options: ServerOptions = {}) {
    this.size = options.size ?? 10;
    this.partSize = options.partSize ?? 4;
    this.partCount = options.partCount ?? Math.ceil(this.size / this.partSize);
    this.terminal = options.terminal;
    this.planCount = options.planCount ?? 1;
    this.recordFailuresRemaining = options.recordFailuresAfterPersist ?? 0;
    for (const partNumber of options.completed ?? []) {
      this.completed.add(partNumber);
    }
  }

  fetch: typeof fetch = async (request, init = {}) => {
    const url = String(request);
    this.calls.push({ url, init });
    if (url.endsWith("/uploads") && init.method === "POST") {
      return json(
        {
          plans: Array.from({ length: this.planCount }, (_, index) => ({
            fileId: `file-${index + 1}`,
            attemptId: `attempt-${index + 1}`,
            target: {
              kind: "multipart",
              partSize: this.partSize,
              partCount: this.partCount,
              expiresAt: "2026-01-02T00:00:00.000Z",
            },
          })),
        },
        201,
      );
    }
    if (url.endsWith("/parts/prepare")) {
      const body = parseBody(init) as {
        readonly partNumbers: readonly number[];
      };
      this.prepareBatches.push([...body.partNumbers]);
      return json({
        targets: body.partNumbers.map((partNumber) => ({
          partNumber,
          url: `https://storage.test/${attemptFromUrl(url)}/part/${partNumber}`,
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          expiresAt: "2026-01-01T00:15:00.000Z",
        })),
      });
    }
    if (url.endsWith("/parts/record")) {
      const body = parseBody(init) as {
        readonly parts: readonly {
          readonly partNumber: number;
          readonly etag: string;
        }[];
      };
      this.recordBatches.push([...body.parts]);
      for (const part of body.parts) {
        this.completed.add(part.partNumber);
      }
      if (this.recordFailuresRemaining > 0) {
        this.recordFailuresRemaining -= 1;
        return error("RECORD_STORE_UNAVAILABLE", true, 503);
      }
      return json({ upload: this.activeStatus(attemptFromUrl(url)) });
    }
    if (url.endsWith("/complete")) {
      return json({ file: this.file(attemptFromUrl(url)) });
    }
    if (url.endsWith("/abort")) {
      return json({ status: "aborted" });
    }
    if (/\/uploads\/[^/]+$/u.test(url)) {
      const attemptId = attemptFromUrl(url);
      if (this.terminal !== undefined) {
        return json({
          upload: { state: "terminal", status: this.terminal },
        });
      }
      return json({ upload: this.activeStatus(attemptId) });
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  activeStatus(attemptId: string) {
    return {
      state: "active",
      fileId: attemptId.replace("attempt", "file"),
      attemptId,
      expectedContentType: "application/octet-stream",
      expectedSize: this.size,
      expiresAt: "2026-01-02T00:00:00.000Z",
      transfer: {
        kind: "multipart",
        partSize: this.partSize,
        partCount: this.partCount,
        completedPartNumbers: [...this.completed].sort(
          (left, right) => left - right,
        ),
      },
    } as const;
  }

  file(attemptId: string) {
    return {
      id: attemptId.replace("attempt", "file"),
      route: "large",
      name: "large.bin",
      contentType: "application/octet-stream",
      size: this.size,
      routeMetadata: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      readyAt: "2026-01-01T00:01:00.000Z",
    } as const;
  }
}

function client(server: MultipartServer, xhr: XhrHarness, partConcurrency = 2) {
  return createFilepackClient<TestRouter>({
    controlFetch: server.fetch,
    xhrFactory: xhr.factory,
    maxConcurrentParts: partConcurrency,
  });
}

function source(size = 10) {
  return {
    blob: new Blob([Uint8Array.from({ length: size }, (_, index) => index)], {
      type: "application/octet-stream",
    }),
    name: "large.bin",
  } as const;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function error(code: string, retryable: boolean, status: number): Response {
  return json(
    { error: { code, message: "Safe server error.", retryable } },
    status,
  );
}

function parseBody(init: RequestInit): unknown {
  return JSON.parse(String(init.body)) as unknown;
}

function attemptFromUrl(url: string): string {
  const match = /\/uploads\/([^/]+)/u.exec(url);
  if (match?.[1] === undefined) {
    throw new Error(`Missing attempt in ${url}`);
  }
  return decodeURIComponent(match[1]);
}

function partNumberFromUrl(url: string): number {
  const value = url.split("/").at(-1);
  if (value === undefined) {
    throw new Error(`Missing part in ${url}`);
  }
  return Number(value);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Filepack browser client multipart uploads", () => {
  it("slices exact parts, bounds concurrency, and records ETags", async () => {
    const server = new MultipartServer();
    const xhr = new XhrHarness();
    const api = client(server, xhr, 2);

    const [result] = await api.upload({
      route: "large",
      files: [source()],
    }).result;

    expect(result?.status).toBe("completed");
    expect(xhr.instances.map((instance) => instance.body?.size)).toEqual([
      4, 4, 2,
    ]);
    expect(xhr.maxActive).toBe(2);
    expect(server.prepareBatches).toEqual([[1, 2, 3]]);
    expect(server.recordBatches).toHaveLength(1);
    expect(server.recordBatches[0]).toEqual([
      { partNumber: 1, etag: '"etag-1"' },
      { partNumber: 2, etag: '"etag-2"' },
      { partNumber: 3, etag: '"etag-3"' },
    ]);
    const bytes = await Promise.all(
      xhr.instances.map(async (instance) => {
        if (instance.body === undefined) {
          throw new Error("Expected uploaded Blob.");
        }
        return Array.from(new Uint8Array(await instance.body.arrayBuffer()));
      }),
    );
    expect(bytes).toEqual([
      [0, 1, 2, 3],
      [4, 5, 6, 7],
      [8, 9],
    ]);
  });

  it("prepares and records no more than 16 parts per request", async () => {
    const server = new MultipartServer({
      size: 40,
      partSize: 2,
      partCount: 20,
    });
    const xhr = new XhrHarness();

    const [result] = await client(server, xhr, 4).upload({
      route: "large",
      files: [source(40)],
    }).result;

    expect(result?.status).toBe("completed");
    expect(server.prepareBatches.map((batch) => batch.length)).toEqual([16, 4]);
    expect(server.recordBatches.map((batch) => batch.length)).toEqual([16, 4]);
  });

  it("rejects a missing CORS-exposed ETag without recording that part", async () => {
    const server = new MultipartServer({ size: 4, partSize: 4, partCount: 1 });
    const xhr = new XhrHarness([{ missingEtag: true }]);

    const [result] = await client(server, xhr).upload({
      route: "large",
      files: [source(4)],
    }).result;

    expect(result?.status).toBe("failed");
    if (result?.status !== "failed") {
      throw new Error("Expected failed result.");
    }
    expect(result.error.code).toBe("UPLOAD_PART_ETAG_MISSING");
    expect(server.recordBatches).toHaveLength(0);
  });

  it("pauses active parts and resumes only missing work", async () => {
    const server = new MultipartServer({ size: 4, partSize: 4, partCount: 1 });
    const xhr = new XhrHarness([{ manual: true }, {}]);
    const api = client(server, xhr, 1);
    const phases: string[] = [];
    const task = api.upload({
      route: "large",
      files: [source(4)],
      onProgress(event) {
        phases.push(event.phase);
      },
    });
    await vi.waitFor(() => {
      expect(xhr.instances).toHaveLength(1);
    });

    task.pause();
    expect(xhr.instances[0]?.aborted).toBe(true);
    task.resume();
    const [result] = await task.result;

    expect(result?.status).toBe("completed");
    expect(xhr.instances).toHaveLength(2);
    expect(server.prepareBatches).toEqual([[1], [1]]);
    expect(phases).toContain("paused");
  });

  it("recovers a persisted receipt after every record response is lost", async () => {
    vi.useFakeTimers();
    const server = new MultipartServer({
      size: 4,
      partSize: 4,
      partCount: 1,
      recordFailuresAfterPersist: 3,
    });
    const xhr = new XhrHarness();
    const task = client(server, xhr).upload({
      route: "large",
      files: [source(4)],
    }).result;

    await vi.runAllTimersAsync();
    const [result] = await task;

    expect(result?.status).toBe("completed");
    expect(server.recordBatches).toHaveLength(3);
    expect(xhr.instances).toHaveLength(1);
  });

  it("reload recovery seeds confirmed bytes and prepares only missing parts", async () => {
    const server = new MultipartServer({ completed: [1] });
    const xhr = new XhrHarness();
    const confirmed: number[] = [];

    const [result] = await client(server, xhr).resumeUpload({
      attemptId: "attempt-1",
      file: source(),
      onProgress(event) {
        if (event.phase === "uploading") {
          confirmed.push(event.confirmedBytes);
        }
      },
    }).result;

    expect(result?.status).toBe("completed");
    expect(server.prepareBatches).toEqual([[2, 3]]);
    expect(confirmed.every((bytes) => bytes >= 4)).toBe(true);
  });

  it("rejects a different original file before preparing parts", async () => {
    const server = new MultipartServer();
    const xhr = new XhrHarness();

    const [result] = await client(server, xhr).resumeUpload({
      attemptId: "attempt-1",
      file: source(9),
    }).result;

    expect(result?.status).toBe("failed");
    if (result?.status !== "failed") {
      throw new Error("Expected failed result.");
    }
    expect(result.error.code).toBe("INVALID_UPLOAD_SOURCE");
    expect(server.prepareBatches).toHaveLength(0);
  });

  it("maps durable terminal status without starting XHR", async () => {
    const server = new MultipartServer({ terminal: "expired" });
    const xhr = new XhrHarness();

    const [result] = await client(server, xhr).resumeUpload({
      attemptId: "attempt-1",
      file: source(),
    }).result;

    expect(result?.status).toBe("failed");
    if (result?.status !== "failed") {
      throw new Error("Expected failed result.");
    }
    expect(result.error.code).toBe("UPLOAD_ATTEMPT_EXPIRED");
    expect(xhr.instances).toHaveLength(0);
  });

  it("preserves input order and partial success across files", async () => {
    const server = new MultipartServer({
      size: 4,
      partSize: 4,
      partCount: 1,
      planCount: 2,
    });
    const xhr = new XhrHarness([{ missingEtag: true }, {}]);

    const results = await client(server, xhr).upload({
      route: "large",
      files: [source(4), source(4)],
    }).result;

    expect(results.map((result) => result.status)).toEqual([
      "failed",
      "completed",
    ]);
    expect(results[0]?.attemptId).toBe("attempt-1");
    expect(results[1]?.attemptId).toBe("attempt-2");
  });

  it("bounds concurrent files independently from part concurrency", async () => {
    const server = new MultipartServer({
      size: 4,
      partSize: 4,
      partCount: 1,
      planCount: 2,
    });
    const xhr = new XhrHarness([{ manual: true }, {}]);
    const api = createFilepackClient<TestRouter>({
      controlFetch: server.fetch,
      xhrFactory: xhr.factory,
      maxConcurrentFiles: 1,
      maxConcurrentParts: 4,
    });
    const resultPromise = api.upload({
      route: "large",
      files: [source(4), source(4)],
    }).result;
    await vi.waitFor(() => {
      expect(xhr.instances).toHaveLength(1);
    });

    await Promise.resolve();
    expect(xhr.instances).toHaveLength(1);
    xhr.instances[0]?.load();
    await vi.waitFor(() => {
      expect(xhr.instances).toHaveLength(2);
    });
    const results = await resultPromise;

    expect(results.map((result) => result.status)).toEqual([
      "completed",
      "completed",
    ]);
  });

  it("applies part concurrency across simultaneous multipart files", async () => {
    const server = new MultipartServer({
      size: 4,
      partSize: 4,
      partCount: 1,
      planCount: 2,
    });
    const xhr = new XhrHarness();
    const api = createFilepackClient<TestRouter>({
      controlFetch: server.fetch,
      xhrFactory: xhr.factory,
      maxConcurrentFiles: 2,
      maxConcurrentParts: 1,
    });

    const results = await api.upload({
      route: "large",
      files: [source(4), source(4)],
    }).result;

    expect(results.map((result) => result.status)).toEqual([
      "completed",
      "completed",
    ]);
    expect(xhr.maxActive).toBe(1);
  });
});
