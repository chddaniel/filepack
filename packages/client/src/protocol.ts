import type { FilepackErrorCode, FilepackFile } from "@filepack/core";
import { abortableDelay } from "./abort.js";
import { FilepackClientError } from "./types.js";
import type { ControlHeaders } from "./types.js";

export interface SingleUploadTarget {
  readonly kind: "single";
  readonly url: string;
  readonly method: "PUT";
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: string;
}

export interface MultipartUploadTarget {
  readonly kind: "multipart";
  readonly partSize: number;
  readonly partCount: number;
  readonly expiresAt: string;
}

export interface UploadPlan {
  readonly fileId: string;
  readonly attemptId: string;
  readonly target: SingleUploadTarget | MultipartUploadTarget;
}

export interface UploadPartTarget {
  readonly partNumber: number;
  readonly url: string;
  readonly method: "PUT";
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: string;
}

export type UploadStatus =
  | {
      readonly state: "active";
      readonly fileId: string;
      readonly attemptId: string;
      readonly expectedContentType: string;
      readonly expectedSize: number;
      readonly expiresAt: string;
      readonly transfer:
        | { readonly kind: "single" }
        | {
            readonly kind: "multipart";
            readonly partSize: number;
            readonly partCount: number;
            readonly completedPartNumbers: readonly number[];
          };
    }
  | { readonly state: "completed"; readonly file: FilepackFile }
  | {
      readonly state: "terminal";
      readonly status: "failed" | "aborted" | "expired";
    };

interface ProtocolOptions {
  readonly basePath: string;
  readonly fetch: typeof globalThis.fetch;
  readonly controlHeaders?: ControlHeaders;
}

const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 250;
const SERVER_ERROR_CODES: readonly FilepackErrorCode[] = [
  "INVALID_CONFIGURATION",
  "INVALID_REQUEST",
  "HTTP_ROUTE_NOT_FOUND",
  "METHOD_NOT_ALLOWED",
  "INVALID_ACTOR",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "UNKNOWN_ROUTE",
  "INVALID_ROUTE_INPUT",
  "INVALID_ROUTE_METADATA",
  "INVALID_FILE_DESCRIPTOR",
  "TOO_MANY_FILES",
  "FILE_TYPE_NOT_ALLOWED",
  "FILE_TOO_LARGE",
  "FILE_NOT_FOUND",
  "UPLOAD_ATTEMPT_NOT_FOUND",
  "UPLOAD_ATTEMPT_ABORTED",
  "UPLOAD_ATTEMPT_FAILED",
  "UPLOAD_ATTEMPT_EXPIRED",
  "UPLOAD_CONFLICT",
  "UPLOAD_PART_INVALID",
  "UPLOAD_PART_CONFLICT",
  "OBJECT_NOT_READY",
  "OBJECT_MISMATCH",
  "DOWNLOAD_UNAVAILABLE",
  "CLEANUP_LEASE_LOST",
  "STORAGE_UNAVAILABLE",
  "RECORD_STORE_UNAVAILABLE",
  "INTERNAL_ERROR",
];

interface ControlRequest {
  readonly path: string;
  readonly method: "GET" | "POST";
  readonly body?: unknown;
  readonly emptyJsonBody?: boolean;
  readonly retry: boolean;
  readonly signal?: AbortSignal;
}

export class ClientProtocol {
  readonly #options: ProtocolOptions;

  constructor(options: ProtocolOptions) {
    this.#options = options;
  }

  async createPlans(
    input: {
      readonly route: string;
      readonly routeInput: unknown;
      readonly files: readonly {
        readonly name: string;
        readonly type: string;
        readonly size: number;
      }[];
    },
    signal?: AbortSignal,
  ): Promise<readonly UploadPlan[]> {
    const body = {
      route: input.route,
      ...(input.routeInput === undefined
        ? {}
        : { routeInput: input.routeInput }),
      files: input.files,
    };
    const value = await this.#request({
      path: "/uploads",
      method: "POST",
      body,
      retry: false,
      signal,
    });
    const plans = field(value, "plans");
    if (!Array.isArray(plans)) {
      throw protocolError();
    }
    return plans.map(parseUploadPlan);
  }

  async status(attemptId: string, signal?: AbortSignal): Promise<UploadStatus> {
    const value = await this.#request({
      path: `/uploads/${encodeURIComponent(attemptId)}`,
      method: "GET",
      retry: true,
      signal,
    });
    return parseUploadStatus(field(value, "upload"));
  }

  async prepareParts(
    attemptId: string,
    partNumbers: readonly number[],
    signal?: AbortSignal,
  ): Promise<readonly UploadPartTarget[]> {
    const value = await this.#request({
      path: `/uploads/${encodeURIComponent(attemptId)}/parts/prepare`,
      method: "POST",
      body: { partNumbers },
      retry: true,
      signal,
    });
    const targets = field(value, "targets");
    if (!Array.isArray(targets)) {
      throw protocolError();
    }
    return targets.map(parsePartTarget);
  }

  async recordParts(
    attemptId: string,
    parts: readonly { readonly partNumber: number; readonly etag: string }[],
    signal?: AbortSignal,
  ): Promise<UploadStatus> {
    const value = await this.#request({
      path: `/uploads/${encodeURIComponent(attemptId)}/parts/record`,
      method: "POST",
      body: { parts },
      retry: true,
      signal,
    });
    return parseUploadStatus(field(value, "upload"));
  }

  async complete(
    attemptId: string,
    signal?: AbortSignal,
  ): Promise<FilepackFile> {
    const value = await this.#request({
      path: `/uploads/${encodeURIComponent(attemptId)}/complete`,
      method: "POST",
      emptyJsonBody: true,
      retry: true,
      signal,
    });
    return parseFile(field(value, "file"));
  }

  async abort(attemptId: string): Promise<void> {
    const value = await this.#request({
      path: `/uploads/${encodeURIComponent(attemptId)}/abort`,
      method: "POST",
      emptyJsonBody: true,
      retry: true,
    });
    if (field(value, "status") !== "aborted") {
      throw protocolError();
    }
  }

  async #request(input: ControlRequest): Promise<Record<string, unknown>> {
    let lastError: FilepackClientError | undefined;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      throwIfCancelled(input.signal);
      try {
        return await this.#requestOnce(input);
      } catch (cause) {
        const error = toClientError(cause);
        lastError = error;
        throwIfCancelled(input.signal);
        if (!input.retry || !error.retryable || attempt === MAX_RETRIES) {
          throw error;
        }
        await abortableDelay(RETRY_DELAY_MS * 2 ** attempt, input.signal);
      }
    }
    throw lastError ?? protocolError();
  }

  async #requestOnce(input: ControlRequest): Promise<Record<string, unknown>> {
    const headers = await abortable(
      resolveHeaders(this.#options.controlHeaders),
      input.signal,
    );
    let body: string | null | undefined;
    if (input.body !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(input.body);
    } else if (input.emptyJsonBody === true) {
      headers.set("content-type", "application/json");
      body = null;
    }

    let response: Response;
    try {
      response = await abortable(
        this.#options.fetch(`${this.#options.basePath}${input.path}`, {
          method: input.method,
          headers,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
          ...(body === undefined ? {} : { body }),
        }),
        input.signal,
      );
    } catch (cause) {
      if (input.signal?.aborted === true) {
        throw cancelledError();
      }
      throw new FilepackClientError("CLIENT_NETWORK_ERROR", {
        retryable: true,
        cause,
      });
    }

    const value = await abortable(parseResponseJson(response), input.signal);
    if (!response.ok) {
      throw parseServerError(value);
    }
    if (!isRecord(value)) {
      throw protocolError();
    }
    return value;
  }
}

async function resolveHeaders(
  input: ControlHeaders | undefined,
): Promise<Headers> {
  const resolved = typeof input === "function" ? await input() : input;
  return new Headers(resolved);
}

async function parseResponseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (cause) {
    throw new FilepackClientError("CLIENT_PROTOCOL_ERROR", { cause });
  }
}

function parseServerError(value: unknown): FilepackClientError {
  if (!isRecord(value) || !isRecord(value.error)) {
    return protocolError();
  }
  const { code, message, retryable } = value.error;
  if (
    typeof code !== "string" ||
    typeof message !== "string" ||
    typeof retryable !== "boolean" ||
    !isServerErrorCode(code)
  ) {
    return protocolError();
  }
  return new FilepackClientError(code, { retryable });
}

function isServerErrorCode(value: string): value is FilepackErrorCode {
  return (SERVER_ERROR_CODES as readonly string[]).includes(value);
}

function parseUploadPlan(value: unknown): UploadPlan {
  if (!isRecord(value)) {
    throw protocolError();
  }
  const fileId = text(value.fileId);
  const attemptId = text(value.attemptId);
  if (!isRecord(value.target)) {
    throw protocolError();
  }
  return {
    fileId,
    attemptId,
    target: parseUploadTarget(value.target),
  };
}

function parseUploadTarget(
  value: Record<string, unknown>,
): SingleUploadTarget | MultipartUploadTarget {
  if (value.kind === "single") {
    return {
      kind: "single",
      url: text(value.url),
      method: put(value.method),
      headers: stringRecord(value.headers),
      expiresAt: text(value.expiresAt),
    };
  }
  if (value.kind === "multipart") {
    return {
      kind: "multipart",
      partSize: positiveInteger(value.partSize),
      partCount: positiveInteger(value.partCount),
      expiresAt: text(value.expiresAt),
    };
  }
  throw protocolError();
}

function parsePartTarget(value: unknown): UploadPartTarget {
  if (!isRecord(value)) {
    throw protocolError();
  }
  return {
    partNumber: positiveInteger(value.partNumber),
    url: text(value.url),
    method: put(value.method),
    headers: stringRecord(value.headers),
    expiresAt: text(value.expiresAt),
  };
}

function parseUploadStatus(value: unknown): UploadStatus {
  if (!isRecord(value)) {
    throw protocolError();
  }
  if (value.state === "completed") {
    return { state: "completed", file: parseFile(value.file) };
  }
  if (value.state === "terminal") {
    if (
      value.status !== "failed" &&
      value.status !== "aborted" &&
      value.status !== "expired"
    ) {
      throw protocolError();
    }
    return { state: "terminal", status: value.status };
  }
  if (value.state !== "active" || !isRecord(value.transfer)) {
    throw protocolError();
  }
  const base = {
    state: "active" as const,
    fileId: text(value.fileId),
    attemptId: text(value.attemptId),
    expectedContentType: text(value.expectedContentType),
    expectedSize: nonNegativeInteger(value.expectedSize),
    expiresAt: text(value.expiresAt),
  };
  if (value.transfer.kind === "single") {
    return { ...base, transfer: { kind: "single" } };
  }
  if (value.transfer.kind !== "multipart") {
    throw protocolError();
  }
  const completed = value.transfer.completedPartNumbers;
  if (!Array.isArray(completed)) {
    throw protocolError();
  }
  return {
    ...base,
    transfer: {
      kind: "multipart",
      partSize: positiveInteger(value.transfer.partSize),
      partCount: positiveInteger(value.transfer.partCount),
      completedPartNumbers: completed.map(positiveInteger),
    },
  };
}

function parseFile(value: unknown): FilepackFile {
  if (!isRecord(value)) {
    throw protocolError();
  }
  return {
    id: text(value.id),
    route: text(value.route),
    name: text(value.name),
    contentType: text(value.contentType),
    size: nonNegativeInteger(value.size),
    routeMetadata: value.routeMetadata as FilepackFile["routeMetadata"],
    createdAt: text(value.createdAt),
    readyAt: text(value.readyAt),
  };
}

function field(value: Record<string, unknown>, name: string): unknown {
  return value[name];
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw protocolError();
  }
  return value;
}

function put(value: unknown): "PUT" {
  if (value !== "PUT") {
    throw protocolError();
  }
  return value;
}

function positiveInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw protocolError();
  }
  return value;
}

function nonNegativeInteger(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw protocolError();
  }
  return value;
}

function stringRecord(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) {
    throw protocolError();
  }
  const output: Record<string, string> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      throw protocolError();
    }
    output[name] = entry;
  }
  return output;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function protocolError(): FilepackClientError {
  return new FilepackClientError("CLIENT_PROTOCOL_ERROR");
}

function toClientError(value: unknown): FilepackClientError {
  return value instanceof FilepackClientError
    ? value
    : new FilepackClientError("CLIENT_PROTOCOL_ERROR", { cause: value });
}

function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  throwIfCancelled(signal);
  if (signal === undefined) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(cancelledError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (cause: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(cause);
      },
    );
  });
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw cancelledError();
  }
}

function cancelledError(): FilepackClientError {
  return new FilepackClientError("UPLOAD_CANCELLED");
}
