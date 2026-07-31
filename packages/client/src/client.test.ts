import { afterEach, describe, expect, it, vi } from "vitest";
import type { UploadRoute } from "@filepack/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { createFilepackClient } from "./client.js";
import { FilepackClientError } from "./types.js";

interface XhrScenario {
  readonly status?: number;
  readonly progress?: readonly number[];
  readonly responseHeaders?: Readonly<Record<string, string>>;
  readonly manual?: boolean;
  readonly networkError?: boolean;
}

interface ControlCall {
  readonly url: string;
  readonly init: RequestInit;
}

type TestRouter = {
  readonly documents: UploadRoute<
    StandardSchemaV1<
      { readonly conversationId: string },
      { readonly conversationId: string }
    >
  >;
};

class FakeEventHub {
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

class FakeXhr extends FakeEventHub {
  readonly upload = new FakeEventHub();
  readonly requestHeaders = new Headers();
  readonly scenario: XhrScenario;
  status = 0;
  method?: string;
  url?: string;
  body?: Blob;
  aborted = false;

  constructor(scenario: XhrScenario) {
    super();
    this.scenario = scenario;
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.requestHeaders.set(name, value);
  }

  send(body: Blob): void {
    this.body = body;
    if (this.scenario.manual === true) {
      return;
    }
    queueMicrotask(() => {
      if (this.aborted) {
        return;
      }
      for (const loaded of this.scenario.progress ?? []) {
        this.progress(loaded, body.size);
      }
      if (this.scenario.networkError === true) {
        this.dispatch("error");
      } else {
        this.load(this.scenario.status ?? 204);
      }
    });
  }

  abort(): void {
    this.aborted = true;
    this.dispatch("abort");
  }

  getResponseHeader(name: string): string | null {
    const entry = Object.entries(this.scenario.responseHeaders ?? {}).find(
      ([header]) => header.toLowerCase() === name.toLowerCase(),
    );
    return entry?.[1] ?? null;
  }

  progress(loaded: number, total: number): void {
    this.upload.dispatch("progress", {
      type: "progress",
      lengthComputable: true,
      loaded,
      total,
    } as ProgressEvent);
  }

  load(status: number): void {
    this.status = status;
    this.dispatch("load");
  }
}

class XhrHarness {
  readonly instances: FakeXhr[] = [];
  readonly #scenarios: XhrScenario[];

  constructor(scenarios: readonly XhrScenario[]) {
    this.#scenarios = [...scenarios];
  }

  factory = (): XMLHttpRequest => {
    const scenario = this.#scenarios.shift();
    if (scenario === undefined) {
      throw new Error("No fake XHR scenario remains.");
    }
    const xhr = new FakeXhr(scenario);
    this.instances.push(xhr);
    return xhr as unknown as XMLHttpRequest;
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function readyFile(id = "file-1") {
  return {
    id,
    route: "documents",
    name: "report.pdf",
    contentType: "application/pdf",
    size: 4,
    routeMetadata: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    readyAt: "2026-01-01T00:00:01.000Z",
  } as const;
}

function setup(input: {
  readonly xhr: readonly XhrScenario[];
  readonly complete?: (init: RequestInit) => Response | Promise<Response>;
  readonly abort?: (init: RequestInit) => Response | Promise<Response>;
  readonly planError?: unknown;
}) {
  const xhr = new XhrHarness(input.xhr);
  const calls: ControlCall[] = [];
  const controlFetch: typeof fetch = async (request, init = {}) => {
    const url = String(request);
    calls.push({ url, init });
    if (url.endsWith("/uploads") && init.method === "POST") {
      if (input.planError !== undefined) {
        return jsonResponse(input.planError, 400);
      }
      return jsonResponse(
        {
          plans: [
            {
              fileId: "file-1",
              attemptId: "attempt-1",
              target: {
                kind: "single",
                url: "https://storage.test/object",
                method: "PUT",
                headers: {
                  "content-type": "application/pdf",
                  "if-none-match": "*",
                },
                expiresAt: "2026-01-01T00:15:00.000Z",
              },
            },
          ],
        },
        201,
      );
    }
    if (url.endsWith("/complete")) {
      return input.complete?.(init) ?? jsonResponse({ file: readyFile() });
    }
    if (url.endsWith("/abort")) {
      return input.abort?.(init) ?? jsonResponse({ status: "aborted" });
    }
    throw new Error(`Unexpected control URL: ${url}`);
  };
  const client = createFilepackClient<TestRouter>({
    controlFetch,
    xhrFactory: xhr.factory,
    controlHeaders: async () => ({ authorization: "Bearer test" }),
  });
  return { calls, client, xhr };
}

function source(): { readonly blob: Blob; readonly name: string } {
  return {
    blob: new Blob([new Uint8Array([1, 2, 3, 4])], {
      type: "application/pdf",
    }),
    name: "report.pdf",
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Filepack browser client single uploads", () => {
  it("rejects base paths that could send control headers cross-origin", () => {
    const unsafe = [
      "\\evil.example",
      "//evil.example",
      "https://evil.example",
      "/api\\filepack",
      "/%2fevil.example",
      "/%2Fevil.example",
      "/%5cevil.example",
      "/%5Cevil.example",
    ];

    for (const basePath of unsafe) {
      expect(() => createFilepackClient<TestRouter>({ basePath })).toThrowError(
        FilepackClientError,
      );
    }
  });

  it("cancels a hanging planning request without retrying it", async () => {
    let calls = 0;
    let requestSignal: AbortSignal | null | undefined;
    const controlFetch: typeof fetch = async (_request, init = {}) => {
      calls += 1;
      requestSignal = init.signal;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    };
    const client = createFilepackClient<TestRouter>({ controlFetch });
    const task = client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
    });
    await vi.waitFor(() => {
      expect(calls).toBe(1);
    });

    task.cancel();
    const [result] = await task.result;

    expect(result?.status).toBe("failed");
    if (result?.status !== "failed") {
      throw new Error("Expected failed result.");
    }
    expect(result.error.code).toBe("UPLOAD_CANCELLED");
    expect(requestSignal?.aborted).toBe(true);
    expect(calls).toBe(1);
  });

  it("cancels hanging resume status then confirms server abort", async () => {
    const calls: ControlCall[] = [];
    let statusSignal: AbortSignal | null | undefined;
    const controlFetch: typeof fetch = async (request, init = {}) => {
      const url = String(request);
      calls.push({ url, init });
      if (url.endsWith("/abort")) {
        return jsonResponse({ status: "aborted" });
      }
      statusSignal = init.signal;
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    };
    const client = createFilepackClient<TestRouter>({ controlFetch });
    const task = client.resumeUpload({
      attemptId: "attempt-1",
      file: source(),
    });
    await vi.waitFor(() => {
      expect(calls).toHaveLength(1);
    });

    task.cancel();
    const [result] = await task.result;

    expect(result?.status).toBe("aborted");
    expect(statusSignal?.aborted).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe("/api/filepack/uploads/attempt-1/abort");
    expect(calls[1]?.init.signal).toBeUndefined();
  });

  it("uses fetch for control, XHR for bytes, and separates progress facts", async () => {
    const fixture = setup({ xhr: [{ progress: [1, 3, 4] }] });
    const events: {
      readonly phase: string;
      readonly transferred: number;
      readonly confirmed: number;
    }[] = [];

    const task = fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
      onProgress(event) {
        events.push({
          phase: event.phase,
          transferred: event.transferredBytes,
          confirmed: event.confirmedBytes,
        });
      },
    });
    const [result] = await task.result;

    expect(result?.status).toBe("completed");
    expect(fixture.calls).toHaveLength(2);
    expect(fixture.calls[0]?.url).toBe("/api/filepack/uploads");
    expect(JSON.parse(String(fixture.calls[0]?.init.body))).toEqual({
      route: "documents",
      routeInput: { conversationId: "conversation-1" },
      files: [{ name: "report.pdf", type: "application/pdf", size: 4 }],
    });
    expect(
      new Headers(fixture.calls[0]?.init.headers).get("authorization"),
    ).toBe("Bearer test");
    expect(fixture.calls[1]?.init.body).toBeNull();
    expect(
      new Headers(fixture.calls[1]?.init.headers).get("content-type"),
    ).toBe("application/json");

    const upload = fixture.xhr.instances[0];
    expect(upload?.method).toBe("PUT");
    expect(upload?.url).toBe("https://storage.test/object");
    expect(upload?.requestHeaders.get("if-none-match")).toBe("*");
    expect(upload?.requestHeaders.get("authorization")).toBeNull();
    expect(events).toContainEqual({
      phase: "uploading",
      transferred: 3,
      confirmed: 0,
    });
    expect(events.at(-1)).toEqual({
      phase: "completed",
      transferred: 4,
      confirmed: 4,
    });
  });

  it("completes after a 412 without sending bytes again", async () => {
    const fixture = setup({ xhr: [{ status: 412 }] });

    const [result] = await fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
    }).result;

    expect(result?.status).toBe("completed");
    expect(fixture.xhr.instances).toHaveLength(1);
    expect(
      fixture.calls.filter((call) => call.url.endsWith("/complete")),
    ).toHaveLength(1);
  });

  it("cancels a hanging completion after 412 and confirms abort", async () => {
    let completionSignal: AbortSignal | null | undefined;
    const fixture = setup({
      xhr: [{ status: 412 }],
      complete: (init) => {
        completionSignal = init.signal;
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => {
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      },
    });
    const task = fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
    });
    await vi.waitFor(() => {
      expect(
        fixture.calls.filter((call) => call.url.endsWith("/complete")),
      ).toHaveLength(1);
    });

    task.cancel();
    await expect(task.result).resolves.toHaveLength(1);
    const [result] = await task.result;

    expect(result?.status).toBe("aborted");
    expect(completionSignal?.aborted).toBe(true);
    expect(
      fixture.calls.filter((call) => call.url.endsWith("/abort")),
    ).toHaveLength(1);
  });

  it("pauses active XHR, ignores late load, and completes before resend", async () => {
    const fixture = setup({ xhr: [{ manual: true }] });
    const phases: string[] = [];
    const task = fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
      onProgress(event) {
        phases.push(event.phase);
      },
    });
    await vi.waitFor(() => {
      expect(fixture.xhr.instances).toHaveLength(1);
    });

    task.pause();
    const first = fixture.xhr.instances[0];
    expect(first?.aborted).toBe(true);
    first?.load(204);
    task.resume();
    const [result] = await task.result;

    expect(result?.status).toBe("completed");
    expect(fixture.xhr.instances).toHaveLength(1);
    expect(phases).toContain("paused");
  });

  it("cancels while paused and confirms abort", async () => {
    const fixture = setup({ xhr: [{ manual: true }] });
    const task = fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
    });
    await vi.waitFor(() => {
      expect(fixture.xhr.instances).toHaveLength(1);
    });

    task.pause();
    await Promise.resolve();
    task.cancel();
    await expect(task.result).resolves.toHaveLength(1);
    const [result] = await task.result;

    expect(result?.status).toBe("aborted");
    expect(
      fixture.calls.filter((call) => call.url.endsWith("/abort")),
    ).toHaveLength(1);
  });

  it("cancels transfer retry backoff and confirms abort", async () => {
    const fixture = setup({ xhr: [{ manual: true }] });
    const task = fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
    });
    await vi.waitFor(() => {
      expect(fixture.xhr.instances).toHaveLength(1);
    });

    fixture.xhr.instances[0]?.load(500);
    await Promise.resolve();
    task.cancel();
    await expect(task.result).resolves.toHaveLength(1);
    const [result] = await task.result;

    expect(result?.status).toBe("aborted");
    expect(fixture.xhr.instances).toHaveLength(1);
    expect(
      fixture.calls.filter((call) => call.url.endsWith("/abort")),
    ).toHaveLength(1);
  });

  it("confirms server abort on cancellation", async () => {
    const fixture = setup({ xhr: [{ manual: true }] });
    const task = fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
    });
    await vi.waitFor(() => {
      expect(fixture.xhr.instances).toHaveLength(1);
    });

    task.cancel();
    const [result] = await task.result;

    expect(result).toMatchObject({
      status: "aborted",
      attemptId: "attempt-1",
    });
    const abortCall = fixture.calls.find((call) => call.url.endsWith("/abort"));
    expect(abortCall?.init.body).toBeNull();
    expect(new Headers(abortCall?.init.headers).get("content-type")).toBe(
      "application/json",
    );
  });

  it("reports retryable failure when server abort is not confirmed", async () => {
    const fixture = setup({
      xhr: [{ manual: true }],
      abort: () =>
        jsonResponse(
          {
            error: {
              code: "STORAGE_UNAVAILABLE",
              message: "Object storage is temporarily unavailable.",
              retryable: false,
            },
          },
          503,
        ),
    });
    const task = fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
    });
    await vi.waitFor(() => {
      expect(fixture.xhr.instances).toHaveLength(1);
    });

    task.cancel();
    const [result] = await task.result;

    expect(result?.status).toBe("failed");
    if (result?.status !== "failed") {
      throw new Error("Expected failed result.");
    }
    expect(result.attemptId).toBe("attempt-1");
    expect(result.error.code).toBe("UPLOAD_ABORT_UNCONFIRMED");
    expect(result.error.retryable).toBe(true);
  });

  it("lets cancellation settle before late 412 recovery", async () => {
    const fixture = setup({ xhr: [{ manual: true }] });
    const task = fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
    });
    await vi.waitFor(() => {
      expect(fixture.xhr.instances).toHaveLength(1);
    });

    fixture.xhr.instances[0]?.load(412);
    task.cancel();
    const [result] = await task.result;

    expect(result?.status).toBe("aborted");
    expect(
      fixture.calls.filter((call) => call.url.endsWith("/complete")),
    ).toHaveLength(0);
  });

  it("cancels a control retry delay without another completion request", async () => {
    let completionCalls = 0;
    const fixture = setup({
      xhr: [{}],
      complete: () => {
        completionCalls += 1;
        return jsonResponse(
          {
            error: {
              code: "STORAGE_UNAVAILABLE",
              message: "Object storage is temporarily unavailable.",
              retryable: true,
            },
          },
          503,
        );
      },
    });
    const task = fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
    });
    await vi.waitFor(() => {
      expect(completionCalls).toBe(1);
    });

    task.cancel();
    const [result] = await task.result;

    expect(result?.status).toBe("aborted");
    expect(completionCalls).toBe(1);
    expect(
      fixture.calls.filter((call) => call.url.endsWith("/abort")),
    ).toHaveLength(1);
  });

  it("does not let observer exceptions change upload state", async () => {
    const fixture = setup({ xhr: [{}] });

    const [result] = await fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
      onProgress() {
        throw new Error("observer failed");
      },
    }).result;

    expect(result?.status).toBe("completed");
  });

  it("rejects unknown server error codes as protocol failures", async () => {
    const fixture = setup({
      xhr: [],
      planError: {
        error: {
          code: "PROVIDER_SECRET_ERROR",
          message: "unsafe",
          retryable: false,
        },
      },
    });

    const [result] = await fixture.client.upload({
      route: "documents",
      input: { conversationId: "conversation-1" },
      files: [source()],
    }).result;

    expect(result?.status).toBe("failed");
    if (result?.status !== "failed") {
      throw new Error("Expected failed result.");
    }
    expect(result.error).toBeInstanceOf(FilepackClientError);
    expect(result.error.code).toBe("CLIENT_PROTOCOL_ERROR");
    expect(result.error.message).not.toContain("unsafe");
  });
});
