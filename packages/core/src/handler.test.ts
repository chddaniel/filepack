import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFilepack } from "./filepack.js";
import { route } from "./routes.js";
import { UPLOAD_CAPABILITY_HEADER } from "./targets.js";
import { FakeFileRecordStore, FakeObjectStorage } from "../test/fakes.js";

const actor = { id: "owner-1" };
const baseUrl = "https://app.test";

function setup(input: { readonly direct?: boolean } = {}) {
  const records = new FakeFileRecordStore();
  const storage = new FakeObjectStorage();
  if (input.direct === true) {
    storage.uploadKind = "direct";
    storage.downloadKind = "direct";
  }
  let authCalls = 0;
  const api = createFilepack({
    records,
    storage,
    routes: {
      documents: route({
        accepts: ["application/pdf"],
        maxFileSize: 10,
        maxFileCount: 2,
      }),
    },
  });
  const handler = api.handler({
    auth() {
      authCalls += 1;
      return actor;
    },
  });
  return { api, handler, records, storage, authCalls: () => authCalls };
}

function request(
  path: string,
  init: RequestInit & { readonly method: string },
): Request {
  return new Request(new URL(path, baseUrl), init);
}

function jsonRequest(path: string, method: "POST", body?: unknown): Request {
  return request(path, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function createPlan(
  handler: ReturnType<typeof setup>["handler"],
  size = 3,
): Promise<{
  readonly fileId: string;
  readonly attemptId: string;
  readonly target: {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  };
}> {
  const response = await handler.POST(
    jsonRequest("/api/filepack/uploads", "POST", {
      route: "documents",
      files: [{ name: "report.pdf", type: "application/pdf", size }],
    }),
  );
  expect(response.status).toBe(201);
  const result = (await json(response)) as {
    readonly plans: readonly {
      readonly fileId: string;
      readonly attemptId: string;
      readonly target: {
        readonly url: string;
        readonly headers: Readonly<Record<string, string>>;
      };
    }[];
  };
  const plan = result.plans[0];
  if (plan === undefined) {
    throw new Error("Expected one upload plan.");
  }
  return plan;
}

async function uploadAndComplete(
  fixture: ReturnType<typeof setup>,
): Promise<Awaited<ReturnType<typeof createPlan>>> {
  const plan = await createPlan(fixture.handler);
  const uploaded = await fixture.handler.PUT(
    request(plan.target.url, {
      method: "PUT",
      headers: { ...plan.target.headers, "content-type": "application/pdf" },
      body: new Uint8Array([1, 2, 3]),
    }),
  );
  expect(uploaded.status).toBe(204);
  const completed = await fixture.handler.POST(
    jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`, "POST"),
  );
  expect(completed.status).toBe(200);
  return plan;
}

describe("Filepack Web handler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses one dispatcher for fetch and every verb alias", () => {
    const { handler } = setup();

    expect(handler.GET).toBe(handler.fetch);
    expect(handler.POST).toBe(handler.fetch);
    expect(handler.PUT).toBe(handler.fetch);
    expect(handler.DELETE).toBe(handler.fetch);
  });

  it("runs a real Request and Response local upload lifecycle", async () => {
    const fixture = setup();
    const plan = await createPlan(fixture.handler);
    expect(fixture.authCalls()).toBe(1);
    expect(plan.target.url).toBe(
      `/api/filepack/uploads/${plan.attemptId}/content`,
    );

    const upload = await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: { ...plan.target.headers, "content-type": "application/pdf" },
        body: new Uint8Array([1, 2, 3]),
      }),
    );
    expect(upload.status).toBe(204);
    expect(fixture.authCalls()).toBe(1);

    const completed = await fixture.handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`, "POST"),
    );
    expect(completed.status).toBe(200);
    const completedBody = await json(completed);
    expect(completedBody.file).toMatchObject({
      id: plan.fileId,
      contentType: "application/pdf",
      size: 3,
    });
    expect(completedBody.file).not.toHaveProperty("ownerId");
    expect(completedBody.file).not.toHaveProperty("objectKey");

    const metadata = await fixture.handler.GET(
      request(`/api/filepack/files/${plan.fileId}`, { method: "GET" }),
    );
    expect(metadata.status).toBe(200);
    const listing = await fixture.handler.GET(
      request("/api/filepack/files?limit=1", { method: "GET" }),
    );
    expect(listing.status).toBe(200);
    expect((await json(listing)).files).toHaveLength(1);

    const prepared = await fixture.handler.POST(
      jsonRequest(`/api/filepack/files/${plan.fileId}/download`, "POST"),
    );
    expect(prepared.status).toBe(200);
    const downloadTarget = await json(prepared);
    if (typeof downloadTarget.url !== "string") {
      throw new Error("Expected download URL.");
    }
    const downloaded = await fixture.handler.GET(
      request(downloadTarget.url, { method: "GET" }),
    );
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get("content-disposition")).toBe(
      'attachment; filename="download"',
    );
    expect(downloaded.headers.get("content-type")).toBe("application/pdf");
    expect(downloaded.headers.get("content-length")).toBe("3");
    expect(downloaded.headers.get("cache-control")).toBe("private, no-store");
    expect(downloaded.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );

    const deleted = await fixture.handler.DELETE(
      request(`/api/filepack/files/${plan.fileId}`, { method: "DELETE" }),
    );
    expect(deleted.status).toBe(200);
    expect(await json(deleted)).toEqual({ status: "deleted" });
    expect(fixture.authCalls()).toBe(6);
  });

  it("serves configured inline media with byte ranges", async () => {
    const records = new FakeFileRecordStore();
    const storage = new FakeObjectStorage();
    const api = createFilepack({
      records,
      storage,
      inlineContentTypes: ["video/mp4"],
      routes: {
        media: route({
          accepts: ["video/mp4"],
          maxFileSize: 10,
          maxFileCount: 1,
        }),
      },
    });
    const handler = api.handler({ auth: () => actor });
    const created = await handler.POST(
      jsonRequest("/api/filepack/uploads", "POST", {
        route: "media",
        files: [{ name: "clip.mp4", type: "video/mp4", size: 5 }],
      }),
    );
    const body = (await json(created)) as {
      readonly plans: readonly [
        {
          readonly attemptId: string;
          readonly fileId: string;
          readonly target: {
            readonly url: string;
            readonly headers: Readonly<Record<string, string>>;
          };
        },
      ];
    };
    const plan = body.plans[0];
    const uploaded = await handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: { ...plan.target.headers, "content-type": "video/mp4" },
        body: new Uint8Array([1, 2, 3, 4, 5]),
      }),
    );
    expect(uploaded.status).toBe(204);
    await handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`, "POST"),
    );
    const prepared = await handler.POST(
      jsonRequest(`/api/filepack/files/${plan.fileId}/download`, "POST", {
        delivery: "inline",
      }),
    );
    const target = (await json(prepared)).url as string;
    const ranged = await handler.GET(
      request(target, {
        method: "GET",
        headers: { range: "bytes=1-3" },
      }),
    );

    expect(prepared.status).toBe(200);
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("accept-ranges")).toBe("bytes");
    expect(ranged.headers.get("content-disposition")).toBe(
      'inline; filename="download"',
    );
    expect(ranged.headers.get("content-range")).toBe("bytes 1-3/5");
    expect(ranged.headers.get("content-length")).toBe("3");
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(
      new Uint8Array([2, 3, 4]),
    );
    const unsatisfiable = await handler.GET(
      request(target, {
        method: "GET",
        headers: { range: "bytes=99-" },
      }),
    );
    expect(unsatisfiable.status).toBe(416);
    expect((await json(unsatisfiable)).error).toMatchObject({
      code: "RANGE_NOT_SATISFIABLE",
    });
  });

  it("routes multipart recovery, part transfer, receipts, and completion", async () => {
    const records = new FakeFileRecordStore();
    const storage = new FakeObjectStorage();
    let authCalls = 0;
    const api = createFilepack({
      records,
      storage,
      multipart: { thresholdBytes: 1 },
      routes: {
        large: route({
          accepts: ["application/octet-stream"],
          maxFileSize: 10,
          maxFileCount: 1,
        }),
      },
    });
    const handler = api.handler({
      auth() {
        authCalls += 1;
        return actor;
      },
    });
    const created = await handler.POST(
      jsonRequest("/api/filepack/uploads", "POST", {
        route: "large",
        files: [
          { name: "resume.bin", type: "application/octet-stream", size: 2 },
        ],
      }),
    );
    const createdBody = (await json(created)) as {
      readonly plans: readonly {
        readonly attemptId: string;
        readonly target: { readonly kind: string; readonly partCount: number };
      }[];
    };
    const plan = createdBody.plans[0];
    expect(created.status).toBe(201);
    expect(plan?.target).toMatchObject({ kind: "multipart", partCount: 1 });
    if (plan === undefined) {
      throw new Error("expected multipart plan");
    }
    const status = await handler.GET(
      request(`/api/filepack/uploads/${plan.attemptId}`, { method: "GET" }),
    );
    expect(status.status).toBe(200);
    const prepared = await handler.POST(
      jsonRequest(
        `/api/filepack/uploads/${plan.attemptId}/parts/prepare`,
        "POST",
        { partNumbers: [1] },
      ),
    );
    const preparedBody = (await json(prepared)) as {
      readonly targets: readonly {
        readonly partNumber: number;
        readonly url: string;
        readonly headers: Readonly<Record<string, string>>;
      }[];
    };
    const target = preparedBody.targets[0];
    if (target === undefined) {
      throw new Error("expected part target");
    }
    const uploaded = await handler.PUT(
      request(target.url, {
        method: "PUT",
        headers: {
          ...target.headers,
          "content-type": "application/octet-stream",
        },
        body: new Uint8Array([1, 2]),
      }),
    );
    expect(uploaded.status).toBe(204);
    const etag = uploaded.headers.get("etag");
    expect(etag).not.toBeNull();
    const recorded = await handler.POST(
      jsonRequest(
        `/api/filepack/uploads/${plan.attemptId}/parts/record`,
        "POST",
        { parts: [{ partNumber: 1, etag }] },
      ),
    );
    expect(recorded.status).toBe(200);
    const completed = await handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`, "POST"),
    );
    expect(completed.status).toBe(200);
    expect(authCalls).toBe(5);
  });

  it("keeps handler base-path overrides isolated", async () => {
    const fixture = setup();
    const first = fixture.api.handler({ auth: () => actor, basePath: "/one/" });
    const second = fixture.api.handler({ auth: () => actor, basePath: "two" });

    const [firstResponse, secondResponse, directPlans] = await Promise.all([
      first.POST(
        jsonRequest("/one/uploads", "POST", {
          route: "documents",
          files: [{ name: "a.pdf", type: "application/pdf", size: 1 }],
        }),
      ),
      second.POST(
        jsonRequest("/two/uploads", "POST", {
          route: "documents",
          files: [{ name: "b.pdf", type: "application/pdf", size: 1 }],
        }),
      ),
      fixture.api.createUploadPlans({
        actor,
        route: "documents",
        routeInput: undefined,
        files: [{ name: "c.pdf", type: "application/pdf", size: 1 }],
      }),
    ]);
    const firstBody = (await json(firstResponse)) as {
      readonly plans: readonly { readonly target: { readonly url: string } }[];
    };
    const secondBody = (await json(secondResponse)) as {
      readonly plans: readonly { readonly target: { readonly url: string } }[];
    };
    expect(firstBody.plans[0]?.target.url).toMatch(/^\/one\/uploads\//);
    expect(secondBody.plans[0]?.target.url).toMatch(/^\/two\/uploads\//);
    const directTarget = directPlans[0]?.target;
    expect(directTarget?.kind).toBe("single");
    if (directTarget?.kind !== "single") {
      throw new Error("expected single upload target");
    }
    expect(directTarget.url).toMatch(/^\/api\/filepack\/uploads\//);
  });

  it("serializes direct storage targets without proxying them", async () => {
    const fixture = setup({ direct: true });
    const plan = await createPlan(fixture.handler);

    expect(plan.target.url).toMatch(/^https:\/\/storage\.test\/upload\//);
    expect(plan.target.headers).toMatchObject({
      "content-type": "application/pdf",
      "if-none-match": "*",
    });
  });

  it("returns exact route and method errors without authenticating", async () => {
    const fixture = setup();

    const missing = await fixture.handler.GET(
      request("/api/filepack/missing", { method: "GET" }),
    );
    expect(missing.status).toBe(404);
    expect(await json(missing)).toEqual({
      error: {
        code: "HTTP_ROUTE_NOT_FOUND",
        message: "The requested Filepack route does not exist.",
        retryable: false,
      },
    });

    const wrongMethod = await fixture.handler.GET(
      request("/api/filepack/uploads?unexpected=true", { method: "GET" }),
    );
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("allow")).toBe("POST");
    expect((await json(wrongMethod)).error).toMatchObject({
      code: "METHOD_NOT_ALLOWED",
    });
    expect(fixture.authCalls()).toBe(0);
  });

  it("rejects malformed control input and query parameters", async () => {
    const fixture = setup();
    const cases = [
      request("/api/filepack/uploads", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      }),
      request("/api/filepack/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
      jsonRequest("/api/filepack/uploads", "POST", {
        route: "documents",
        files: [],
        ownerId: "other",
      }),
      request("/api/filepack/files?limit=1&limit=2", { method: "GET" }),
      request("/api/filepack/files?ownerId=other", { method: "GET" }),
      request("/api/filepack/files?limit=1.5", { method: "GET" }),
      request("/api/filepack/files?limit=101", { method: "GET" }),
    ];

    for (const candidate of cases) {
      const response = await fixture.handler.fetch(candidate);
      expect(response.status).toBe(400);
      expect((await json(response)).error).toMatchObject({
        code: "INVALID_REQUEST",
      });
    }
  });

  it("enforces the streamed JSON limit and rejects malformed UTF-8", async () => {
    const fixture = setup();
    const oversized = await fixture.handler.POST(
      request("/api/filepack/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{"route":"documents","files":[],"routeInput":"${"x".repeat(2 * 1024 * 1024)}"}`,
      }),
    );
    const invalidUtf8 = await fixture.handler.POST(
      request("/api/filepack/uploads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: new Uint8Array([0xc3, 0x28]),
      }),
    );

    expect(oversized.status).toBe(400);
    expect(invalidUtf8.status).toBe(400);
  });

  it("authenticates control routes exactly once and never transfer routes", async () => {
    const fixture = setup();
    const plan = await createPlan(fixture.handler);
    const callsAfterPlan = fixture.authCalls();
    await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: { ...plan.target.headers, "content-type": "application/pdf" },
        body: new Uint8Array([1, 2, 3]),
      }),
    );
    expect(fixture.authCalls()).toBe(callsAfterPlan);

    await fixture.handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`, "POST"),
    );
    const prepared = await fixture.handler.POST(
      jsonRequest(`/api/filepack/files/${plan.fileId}/download`, "POST"),
    );
    const target = await json(prepared);
    if (typeof target.url !== "string") {
      throw new Error("Expected download URL.");
    }
    const beforeDownload = fixture.authCalls();
    await fixture.handler.GET(request(target.url, { method: "GET" }));
    expect(fixture.authCalls()).toBe(beforeDownload);
  });

  it("rejects unavailable local transfers without revealing lifecycle state", async () => {
    const fixture = setup();
    const plan = await createPlan(fixture.handler);

    const missing = await fixture.handler.PUT(
      request("/api/filepack/uploads/missing/content", {
        method: "PUT",
        headers: {
          "content-type": "application/pdf",
          [UPLOAD_CAPABILITY_HEADER]: "unknown",
        },
        body: new Uint8Array([1]),
      }),
    );
    await fixture.handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/abort`, "POST"),
    );
    const terminal = await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: { ...plan.target.headers, "content-type": "application/pdf" },
        body: new Uint8Array([1]),
      }),
    );
    expect(missing.status).toBe(404);
    expect(terminal.status).toBe(404);
    expect(await json(missing)).toEqual(await json(terminal));
  });

  it("hides expired active local attempts like missing attempts", async () => {
    const fixture = setup();
    const plan = await createPlan(fixture.handler);
    vi.advanceTimersByTime(16 * 60 * 1_000);

    const expired = await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: {
          ...plan.target.headers,
          "content-type": "application/pdf",
        },
        body: new Uint8Array([1]),
      }),
    );

    expect(expired.status).toBe(404);
    expect((await json(expired)).error).toMatchObject({
      code: "UPLOAD_ATTEMPT_NOT_FOUND",
    });
  });

  it("maps auth and internal failures to safe JSON", async () => {
    const fixture = setup();
    const unauthenticated = fixture.api.handler({ auth: () => null });
    const failed = fixture.api.handler({
      auth() {
        throw new Error("secret provider credential");
      },
    });

    const noActor = await unauthenticated.GET(
      request("/api/filepack/files", { method: "GET" }),
    );
    expect(noActor.status).toBe(401);
    const internal = await failed.GET(
      request("/api/filepack/files", { method: "GET" }),
    );
    expect(internal.status).toBe(500);
    expect(await internal.text()).not.toContain("secret provider credential");
  });

  it("maps lifecycle and route-policy failures to stable HTTP statuses", async () => {
    const fixture = setup();
    const tooLarge = await fixture.handler.POST(
      jsonRequest("/api/filepack/uploads", "POST", {
        route: "documents",
        files: [{ name: "big.pdf", type: "application/pdf", size: 11 }],
      }),
    );
    const wrongType = await fixture.handler.POST(
      jsonRequest("/api/filepack/uploads", "POST", {
        route: "documents",
        files: [{ name: "note.txt", type: "text/plain", size: 1 }],
      }),
    );
    const plan = await createPlan(fixture.handler);
    const notReady = await fixture.handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`, "POST"),
    );
    const unavailableDownload = await fixture.handler.GET(
      request("/api/filepack/downloads/v1.missing", { method: "GET" }),
    );

    expect(tooLarge.status).toBe(413);
    expect((await json(tooLarge)).error).toMatchObject({
      code: "FILE_TOO_LARGE",
    });
    expect(wrongType.status).toBe(415);
    expect((await json(wrongType)).error).toMatchObject({
      code: "FILE_TYPE_NOT_ALLOWED",
    });
    expect(notReady.status).toBe(409);
    expect((await json(notReady)).error).toMatchObject({
      code: "OBJECT_NOT_READY",
      retryable: true,
    });
    expect(unavailableDownload.status).toBe(404);
  });

  it("keeps abort retry-safe through the handler", async () => {
    const fixture = setup();
    const plan = await createPlan(fixture.handler);

    const first = await fixture.handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/abort`, "POST"),
    );
    const retry = await fixture.handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/abort`, "POST"),
    );

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(await first.json()).toEqual({ status: "aborted" });
    expect(await retry.json()).toEqual({ status: "aborted" });
  });

  it.each(["slash/value", "back\\value", ".", "..", "%", "雪"])(
    "round-trips handler download capability %j as one versioned segment",
    async (capability) => {
      const fixture = setup();
      const plan = await uploadAndComplete(fixture);
      fixture.storage.nextDownloadCapability = capability;

      const prepared = await fixture.handler.POST(
        jsonRequest(`/api/filepack/files/${plan.fileId}/download`, "POST"),
      );
      const target = await json(prepared);
      expect(target.url).toBe(
        `/api/filepack/downloads/v1.${encodeURIComponent(capability)}`,
      );
      if (typeof target.url !== "string") {
        throw new Error("Expected download URL.");
      }
      const downloaded = await fixture.handler.GET(
        request(target.url, { method: "GET" }),
      );
      expect(downloaded.status).toBe(200);
      expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(
        new Uint8Array([1, 2, 3]),
      );
    },
  );

  it.each([
    "/api/filepack/downloads/missing-prefix",
    "/api/filepack/downloads/v1.",
    "/api/filepack/downloads/v1.%",
    "/api/filepack/downloads/v2.value",
    "/api/filepack/downloads/v1.raw/slash",
  ])("rejects malformed download capability wire path %s", async (path) => {
    const fixture = setup();

    const response = await fixture.handler.GET(
      request(path, { method: "GET" }),
    );

    expect(response.status).toBe(400);
    expect((await json(response)).error).toMatchObject({
      code: "INVALID_REQUEST",
    });
    expect(fixture.authCalls()).toBe(0);
  });

  it("rejects every body on no-input control operations before lifecycle execution", async () => {
    const fixture = setup();
    const completePlan = await createPlan(fixture.handler);
    const authAfterPlan = fixture.authCalls();

    const malformedComplete = await fixture.handler.POST(
      request(`/api/filepack/uploads/${completePlan.attemptId}/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
    );
    expect(malformedComplete.status).toBe(400);
    expect(fixture.authCalls()).toBe(authAfterPlan + 1);

    const uploaded = await fixture.handler.PUT(
      request(completePlan.target.url, {
        method: "PUT",
        headers: {
          ...completePlan.target.headers,
          "content-type": "application/pdf",
        },
        body: new Uint8Array([1, 2, 3]),
      }),
    );
    expect(uploaded.status).toBe(204);
    const completed = await fixture.handler.POST(
      jsonRequest(
        `/api/filepack/uploads/${completePlan.attemptId}/complete`,
        "POST",
      ),
    );
    expect(completed.status).toBe(200);

    const bodyDownload = await fixture.handler.POST(
      jsonRequest(
        `/api/filepack/files/${completePlan.fileId}/download`,
        "POST",
        {},
      ),
    );
    expect(bodyDownload.status).toBe(400);
    const prepared = await fixture.handler.POST(
      jsonRequest(
        `/api/filepack/files/${completePlan.fileId}/download`,
        "POST",
      ),
    );
    expect(prepared.status).toBe(200);

    const abortPlan = await createPlan(fixture.handler);
    const oversizedAbort = await fixture.handler.POST(
      request(`/api/filepack/uploads/${abortPlan.attemptId}/abort`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(2 * 1024 * 1024 + 1),
      }),
    );
    expect(oversizedAbort.status).toBe(400);
    const aborted = await fixture.handler.POST(
      jsonRequest(`/api/filepack/uploads/${abortPlan.attemptId}/abort`, "POST"),
    );
    expect(aborted.status).toBe(200);
    expect(fixture.authCalls()).toBe(8);
  });

  it("requires upload capabilities, exact content type, and a body", async () => {
    const fixture = setup();
    const plan = await createPlan(fixture.handler);
    const noCapability = await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: { "content-type": "application/pdf" },
        body: new Uint8Array([1]),
      }),
    );
    const wrongType = await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: {
          "content-type": "text/plain",
          [UPLOAD_CAPABILITY_HEADER]:
            plan.target.headers[UPLOAD_CAPABILITY_HEADER] ?? "",
        },
        body: new Uint8Array([1]),
      }),
    );
    const noBody = await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: { ...plan.target.headers, "content-type": "application/pdf" },
      }),
    );

    expect(noCapability.status).toBe(400);
    expect(wrongType.status).toBe(400);
    expect(noBody.status).toBe(400);
    expect((await json(noBody)).error).toMatchObject({
      code: "INVALID_REQUEST",
    });
  });

  it("accepts zero-byte PUTs when a bridge drops the body and preserves retries", async () => {
    const fixture = setup();
    const plan = await createPlan(fixture.handler, 0);

    const missingCapability = await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: { "content-type": "application/pdf" },
      }),
    );
    const wrongMime = await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: {
          ...plan.target.headers,
          "content-type": "text/plain",
        },
      }),
    );
    const uploaded = await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: { ...plan.target.headers, "content-type": "application/pdf" },
      }),
    );

    expect(missingCapability.status).toBe(400);
    expect((await json(missingCapability)).error).toMatchObject({
      code: "INVALID_REQUEST",
    });
    expect(wrongMime.status).toBe(400);
    expect((await json(wrongMime)).error).toMatchObject({
      code: "INVALID_REQUEST",
    });
    expect(uploaded.status).toBe(204);

    const completed = await fixture.handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`, "POST"),
    );
    const completionBody = await json(completed);
    const completionRetry = await fixture.handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`, "POST"),
    );
    const repeatedTransfer = await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: { ...plan.target.headers, "content-type": "application/pdf" },
      }),
    );

    expect(completed.status).toBe(200);
    expect(completionBody.file).toMatchObject({
      id: plan.fileId,
      contentType: "application/pdf",
      size: 0,
    });
    expect(completionRetry.status).toBe(200);
    expect(await json(completionRetry)).toEqual(completionBody);
    expect(repeatedTransfer.status).toBe(404);
  });

  it("accepts a direct Web Request with an empty Blob for a zero-byte upload", async () => {
    const fixture = setup();
    const plan = await createPlan(fixture.handler, 0);
    const uploaded = await fixture.handler.PUT(
      request(plan.target.url, {
        method: "PUT",
        headers: { ...plan.target.headers, "content-type": "application/pdf" },
        body: new Blob([], { type: "application/pdf" }),
      }),
    );

    expect(uploaded.status).toBe(204);
    const completed = await fixture.handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`, "POST"),
    );
    expect(completed.status).toBe(200);
    expect((await json(completed)).file).toMatchObject({ size: 0 });
  });

  it("keeps null multipart part bodies invalid", async () => {
    const records = new FakeFileRecordStore();
    const storage = new FakeObjectStorage();
    const api = createFilepack({
      records,
      storage,
      multipart: { thresholdBytes: 1 },
      routes: {
        large: route({
          accepts: ["application/octet-stream"],
          maxFileSize: 10,
          maxFileCount: 1,
        }),
      },
    });
    const handler = api.handler({ auth: () => actor });
    const created = await handler.POST(
      jsonRequest("/api/filepack/uploads", "POST", {
        route: "large",
        files: [
          { name: "empty-part.bin", type: "application/octet-stream", size: 2 },
        ],
      }),
    );
    const createdBody = (await json(created)) as {
      readonly plans: readonly {
        readonly attemptId: string;
        readonly target: { readonly partCount: number };
      }[];
    };
    const plan = createdBody.plans[0];
    if (plan === undefined || plan.target.partCount !== 1) {
      throw new Error("expected one-part multipart plan");
    }
    const prepared = await handler.POST(
      jsonRequest(
        `/api/filepack/uploads/${plan.attemptId}/parts/prepare`,
        "POST",
        { partNumbers: [1] },
      ),
    );
    const preparedBody = (await json(prepared)) as {
      readonly targets: readonly {
        readonly url: string;
        readonly headers: Readonly<Record<string, string>>;
      }[];
    };
    const target = preparedBody.targets[0];
    if (target === undefined) {
      throw new Error("expected multipart target");
    }
    const uploaded = await handler.PUT(
      request(target.url, {
        method: "PUT",
        headers: {
          ...target.headers,
          "content-type": "application/octet-stream",
        },
      }),
    );

    expect(uploaded.status).toBe(400);
    expect((await json(uploaded)).error).toMatchObject({
      code: "INVALID_REQUEST",
    });
  });
});
