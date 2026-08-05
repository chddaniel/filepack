import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { memoryAdapter } from "@filepack/adapter-memory";
import { createFilepack, route } from "@filepack/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { localAdapter } from "../src/index.js";

let directory = "";

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "filepack-handler-"));
});

afterEach(async () => {
  if (directory !== "") {
    await rm(directory, { recursive: true, force: true });
  }
});

describe("local and memory handler integration", () => {
  it("persists and downloads a zero-byte upload when the bridge drops its body", async () => {
    const { handler } = createIntegration();
    const plan = await createUploadPlan(handler, 0);

    const uploaded = await handler.PUT(
      new Request(new URL(plan.target.url, "https://app.test"), {
        method: "PUT",
        headers: { ...plan.target.headers, "content-type": "application/pdf" },
      }),
    );
    expect(uploaded.status).toBe(204);
    expect(
      (await readdir(directory)).some((entry) => entry.endsWith(".fpl")),
    ).toBe(true);

    const completed = await handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`),
    );
    const completionBody = await completed.json();
    const completionRetry = await handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`),
    );
    expect(completed.status).toBe(200);
    expect(completionBody.file).toMatchObject({
      id: plan.fileId,
      contentType: "application/pdf",
      size: 0,
    });
    expect(await completionRetry.json()).toEqual(completionBody);

    const prepared = await handler.POST(
      jsonRequest(`/api/filepack/files/${plan.fileId}/download`),
    );
    const target = (await prepared.json()) as { readonly url: string };
    const downloaded = await handler.GET(
      new Request(new URL(target.url, "https://app.test")),
    );
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get("content-length")).toBe("0");
    expect(new Uint8Array(await downloaded.arrayBuffer())).toHaveLength(0);
  });

  it("uploads, verifies, downloads, and deletes through real Web requests", async () => {
    const api = createFilepack({
      records: memoryAdapter(),
      storage: localAdapter({ directory }),
      cleanupSettlementSeconds: 0,
      routes: {
        documents: route({
          accepts: ["application/pdf"],
          maxFileSize: 10,
          maxFileCount: 1,
        }),
      },
    });
    let authCalls = 0;
    const handler = api.handler({
      auth() {
        authCalls += 1;
        return { id: "owner-1" };
      },
    });

    const planned = await handler.POST(
      jsonRequest("/api/filepack/uploads", {
        route: "documents",
        files: [{ name: "report.pdf", type: "application/pdf", size: 3 }],
      }),
    );
    expect(planned.status).toBe(201);
    const planBody = (await planned.json()) as {
      readonly plans: readonly {
        readonly fileId: string;
        readonly attemptId: string;
        readonly target: {
          readonly url: string;
          readonly headers: Readonly<Record<string, string>>;
        };
      }[];
    };
    const plan = planBody.plans[0];
    if (plan === undefined) {
      throw new Error("Expected one upload plan.");
    }

    const uploaded = await handler.PUT(
      new Request(new URL(plan.target.url, "https://app.test"), {
        method: "PUT",
        headers: { ...plan.target.headers, "content-type": "application/pdf" },
        body: new Uint8Array([1, 2, 3]),
      }),
    );
    expect(uploaded.status).toBe(204);
    expect(authCalls).toBe(1);

    const completed = await handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`),
    );
    const completionRetry = await handler.POST(
      jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`),
    );
    expect(completed.status).toBe(200);
    expect(await completionRetry.json()).toEqual(
      await completed.clone().json(),
    );

    const prepared = await handler.POST(
      jsonRequest(`/api/filepack/files/${plan.fileId}/download`),
    );
    const target = (await prepared.json()) as {
      readonly url: string;
      readonly expiresAt: string;
    };
    const downloaded = await handler.GET(
      new Request(new URL(target.url, "https://app.test")),
    );
    expect(downloaded.status).toBe(200);
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );

    const deleted = await handler.DELETE(
      new Request(
        new URL(`/api/filepack/files/${plan.fileId}`, "https://app.test"),
        { method: "DELETE" },
      ),
    );
    const deleteRetry = await handler.DELETE(
      new Request(
        new URL(`/api/filepack/files/${plan.fileId}`, "https://app.test"),
        { method: "DELETE" },
      ),
    );
    expect(await deleted.json()).toEqual({ status: "deleted" });
    expect(await deleteRetry.json()).toEqual({ status: "deleted" });
    expect(authCalls).toBe(6);
  });

  it.each(["", "invalid", "%"])(
    "maps malformed memory cursor %j to an invalid request",
    async (cursor) => {
      const { handler } = createIntegration();
      const response = await handler.GET(
        new Request(
          new URL(
            `/api/filepack/files?cursor=${encodeURIComponent(cursor)}`,
            "https://app.test",
          ),
        ),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: "INVALID_REQUEST" },
      });
    },
  );

  it("prevents a delayed handler PUT from surviving an abort race", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { api, handler } = createIntegration({ uploadTargetTtlSeconds: 1 });
    const plan = await createUploadPlan(handler);
    const delayed = delayedStream(new Uint8Array([1]), new Uint8Array([2, 3]));
    try {
      const upload = handler.PUT(streamUploadRequest(plan, delayed.body));
      await delayed.started;

      const aborted = await handler.POST(
        jsonRequest(`/api/filepack/uploads/${plan.attemptId}/abort`),
      );
      expect(aborted.status).toBe(200);
      delayed.resume();
      expect((await upload).status).toBe(409);

      const completion = await handler.POST(
        jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`),
      );
      expect(completion.status).toBe(409);
      expect(await completion.json()).toMatchObject({
        error: { code: "UPLOAD_ATTEMPT_ABORTED" },
      });
      vi.advanceTimersByTime(2_000);
      await api.runObjectCleanup();
      expect(await readdir(directory)).toEqual([]);
      expect(
        (
          await handler.GET(
            new Request(
              new URL(`/api/filepack/files/${plan.fileId}`, "https://app.test"),
            ),
          )
        ).status,
      ).toBe(404);
    } finally {
      delayed.resume();
      vi.useRealTimers();
    }
  });

  it("prevents a delayed handler PUT from surviving expiry reaping", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { api, handler } = createIntegration({ uploadTargetTtlSeconds: 1 });
    const plan = await createUploadPlan(handler);
    const delayed = delayedStream(new Uint8Array([1]), new Uint8Array([2, 3]));
    try {
      const upload = handler.PUT(streamUploadRequest(plan, delayed.body));
      await delayed.started;
      vi.advanceTimersByTime(2_000);

      await expect(api.reapExpiredUploads()).resolves.toEqual({ expired: 1 });
      delayed.resume();
      expect((await upload).status).toBe(409);

      const completion = await handler.POST(
        jsonRequest(`/api/filepack/uploads/${plan.attemptId}/complete`),
      );
      expect(completion.status).toBe(410);
      expect(await completion.json()).toMatchObject({
        error: { code: "UPLOAD_ATTEMPT_EXPIRED" },
      });
      expect(await readdir(directory)).toEqual([]);
      expect(
        (
          await handler.GET(
            new Request(
              new URL(`/api/filepack/files/${plan.fileId}`, "https://app.test"),
            ),
          )
        ).status,
      ).toBe(404);
    } finally {
      delayed.resume();
      vi.useRealTimers();
    }
  });
});

function createIntegration(
  options: { readonly uploadTargetTtlSeconds?: number } = {},
) {
  const api = createFilepack({
    records: memoryAdapter(),
    storage: localAdapter({ directory }),
    cleanupSettlementSeconds: 0,
    ...(options.uploadTargetTtlSeconds === undefined
      ? {}
      : { uploadTargetTtlSeconds: options.uploadTargetTtlSeconds }),
    routes: {
      documents: route({
        accepts: ["application/pdf"],
        maxFileSize: 10,
        maxFileCount: 1,
      }),
    },
  });
  const handler = api.handler({ auth: () => ({ id: "owner-1" }) });
  return { api, handler };
}

interface IntegrationPlan {
  readonly fileId: string;
  readonly attemptId: string;
  readonly target: {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  };
}

async function createUploadPlan(
  handler: ReturnType<typeof createIntegration>["handler"],
  size = 3,
): Promise<IntegrationPlan> {
  const response = await handler.POST(
    jsonRequest("/api/filepack/uploads", {
      route: "documents",
      files: [{ name: "race.pdf", type: "application/pdf", size }],
    }),
  );
  const body = (await response.json()) as {
    readonly plans: readonly IntegrationPlan[];
  };
  const plan = body.plans[0];
  if (plan === undefined) {
    throw new Error("Expected upload plan.");
  }
  return plan;
}

function streamUploadRequest(
  plan: IntegrationPlan,
  body: ReadableStream<Uint8Array>,
): Request {
  return new Request(new URL(plan.target.url, "https://app.test"), {
    method: "PUT",
    headers: { ...plan.target.headers, "content-type": "application/pdf" },
    body,
    duplex: "half",
  } as RequestInit & { readonly duplex: "half" });
}

function delayedStream(
  first: Uint8Array,
  remaining: Uint8Array,
): {
  readonly body: ReadableStream<Uint8Array>;
  readonly started: Promise<void>;
  readonly resume: () => void;
} {
  let started: (() => void) | undefined;
  let resume: (() => void) | undefined;
  let pull = 0;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const resumePromise = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return {
    body: new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (pull === 0) {
            pull += 1;
            controller.enqueue(first);
            started?.();
            return;
          }
          await resumePromise;
          controller.enqueue(remaining);
          controller.close();
        },
      },
      { highWaterMark: 0 },
    ),
    started: startedPromise,
    resume: () => resume?.(),
  };
}

function jsonRequest(path: string, body?: unknown): Request {
  return new Request(new URL(path, "https://app.test"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
