import { validateActor } from "./authorization.js";
import type {
  ActiveUploadAttempt,
  FilepackActor,
  UploadFileDescriptor,
} from "./domain.js";
import {
  asRecordStoreError,
  asStorageError,
  FilepackError,
  isFilepackError,
  type FilepackErrorCode,
} from "./errors.js";
import type { FileRecordStore } from "./file-record-store.js";
import type { FilepackApi, UploadPlan } from "./filepack.js";
import type {
  DownloadDelivery,
  DownloadRange,
  ObjectStorage,
} from "./object-storage.js";
import type { FilepackRouter, RouteInput } from "./routes.js";
import { normalizeBasePath, UPLOAD_CAPABILITY_HEADER } from "./targets.js";

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const JSON_CONTENT_TYPE = "application/json";
const JSON_HEADERS = {
  "cache-control": "no-store",
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
} as const;
const ERROR_STATUS: Readonly<Record<FilepackErrorCode, number>> = {
  INVALID_CONFIGURATION: 500,
  INVALID_REQUEST: 400,
  HTTP_ROUTE_NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  INVALID_ACTOR: 401,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  UNKNOWN_ROUTE: 404,
  INVALID_ROUTE_INPUT: 400,
  INVALID_ROUTE_METADATA: 400,
  INVALID_FILE_DESCRIPTOR: 400,
  TOO_MANY_FILES: 400,
  FILE_TYPE_NOT_ALLOWED: 415,
  FILE_TOO_LARGE: 413,
  FILE_NOT_FOUND: 404,
  UPLOAD_ATTEMPT_NOT_FOUND: 404,
  UPLOAD_ATTEMPT_ABORTED: 409,
  UPLOAD_ATTEMPT_FAILED: 409,
  UPLOAD_ATTEMPT_EXPIRED: 410,
  UPLOAD_CONFLICT: 409,
  UPLOAD_PART_INVALID: 400,
  UPLOAD_PART_CONFLICT: 409,
  OBJECT_NOT_READY: 409,
  OBJECT_MISMATCH: 422,
  DOWNLOAD_UNAVAILABLE: 404,
  RANGE_NOT_SATISFIABLE: 416,
  CLEANUP_LEASE_LOST: 409,
  STORAGE_UNAVAILABLE: 503,
  RECORD_STORE_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

/** Host authentication hook evaluated once for each control request. */
export type AuthHook = (
  request: Request,
) => FilepackActor | null | Promise<FilepackActor | null>;

/** Configuration for one Web-standard Filepack handler. */
export interface FilepackHandlerOptions {
  /** Resolves the host actor for authenticated control requests. */
  readonly auth: AuthHook;
  /** Handler-local base path override. */
  readonly basePath?: string;
}

/** Web-standard Filepack dispatcher with framework-friendly verb aliases. */
export interface FilepackHandler {
  /** Dispatches a GET request. */
  readonly GET: (request: Request) => Promise<Response>;
  /** Dispatches a POST request. */
  readonly POST: (request: Request) => Promise<Response>;
  /** Dispatches a PUT request. */
  readonly PUT: (request: Request) => Promise<Response>;
  /** Dispatches a DELETE request. */
  readonly DELETE: (request: Request) => Promise<Response>;
  /** Dispatches any supported request method. */
  readonly fetch: (request: Request) => Promise<Response>;
}

/** Internal dependencies used to bind the handler to one Filepack instance. */
export interface FilepackHandlerContext<TRouter extends FilepackRouter> {
  readonly api: FilepackApi<TRouter>;
  readonly storage: ObjectStorage;
  readonly records: FileRecordStore;
  readonly instanceBasePath: string;
  readonly apiForBasePath: (basePath: string) => FilepackApi<TRouter>;
}

interface UploadPlanRequest {
  readonly route: string;
  readonly routeInput: unknown;
  readonly files: readonly UploadFileDescriptor[];
}

type MatchedRoute =
  | { readonly kind: "createPlans" }
  | { readonly kind: "uploadContent"; readonly attemptId: string }
  | { readonly kind: "uploadStatus"; readonly attemptId: string }
  | { readonly kind: "prepareParts"; readonly attemptId: string }
  | { readonly kind: "recordParts"; readonly attemptId: string }
  | {
      readonly kind: "uploadPartContent";
      readonly attemptId: string;
      readonly partNumber: number;
    }
  | { readonly kind: "complete"; readonly attemptId: string }
  | { readonly kind: "abort"; readonly attemptId: string }
  | { readonly kind: "listFiles" }
  | { readonly kind: "file"; readonly fileId: string }
  | { readonly kind: "prepareDownload"; readonly fileId: string }
  | { readonly kind: "downloadContent"; readonly capability: string };

/** Creates the HTTP boundary for one validated Filepack instance. */
export function createFilepackHandler<TRouter extends FilepackRouter>(
  context: FilepackHandlerContext<TRouter>,
  options: FilepackHandlerOptions,
): FilepackHandler {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.auth !== "function"
  ) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  const basePath = normalizeBasePath(
    options.basePath ?? context.instanceBasePath,
  );
  const api =
    basePath === context.instanceBasePath
      ? context.api
      : context.apiForBasePath(basePath);

  const dispatch = async (request: Request): Promise<Response> => {
    try {
      return await dispatchRequest(
        context,
        api,
        options.auth,
        basePath,
        request,
      );
    } catch (cause) {
      return errorResponse(normalizeHandlerError(cause));
    }
  };

  return {
    GET: dispatch,
    POST: dispatch,
    PUT: dispatch,
    DELETE: dispatch,
    fetch: dispatch,
  };
}

async function dispatchRequest<TRouter extends FilepackRouter>(
  context: FilepackHandlerContext<TRouter>,
  api: FilepackApi<TRouter>,
  auth: AuthHook,
  basePath: string,
  request: Request,
): Promise<Response> {
  const url = parseUrl(request.url);
  const matched = matchRoute(url.pathname, basePath);
  assertMethod(matched, request.method);
  assertQuery(matched, url.searchParams);

  if (matched.kind === "uploadContent") {
    return putUploadContent(
      context.records,
      context.storage,
      request,
      matched.attemptId,
    );
  }
  if (matched.kind === "uploadPartContent") {
    return putUploadPartContent(
      context.records,
      context.storage,
      request,
      matched.attemptId,
      matched.partNumber,
    );
  }
  if (matched.kind === "downloadContent") {
    return getDownloadContent(context.storage, request, matched.capability);
  }

  const actor = await authenticate(auth, request);
  return dispatchControlRoute(api, actor, matched, url.searchParams, request);
}

async function dispatchControlRoute<TRouter extends FilepackRouter>(
  api: FilepackApi<TRouter>,
  actor: FilepackActor,
  matched: Exclude<
    MatchedRoute,
    {
      readonly kind: "uploadContent" | "uploadPartContent" | "downloadContent";
    }
  >,
  searchParams: URLSearchParams,
  request: Request,
): Promise<Response> {
  switch (matched.kind) {
    case "createPlans": {
      requireJsonContentType(request);
      const body = await parseUploadPlanRequest(request);
      const plans = await createPlans(api, actor, body);
      return jsonResponse({ plans }, 201);
    }
    case "uploadStatus": {
      rejectOperationBody(request);
      const upload = await api.getUploadStatus({
        actor,
        attemptId: matched.attemptId,
      });
      return jsonResponse({ upload }, 200);
    }
    case "prepareParts": {
      requireJsonContentType(request);
      const partNumbers = await parsePreparePartsRequest(request);
      const result = await api.prepareUploadParts({
        actor,
        attemptId: matched.attemptId,
        partNumbers,
      });
      return jsonResponse(result, 200);
    }
    case "recordParts": {
      requireJsonContentType(request);
      const parts = await parseRecordPartsRequest(request);
      const upload = await api.recordUploadParts({
        actor,
        attemptId: matched.attemptId,
        parts,
      });
      return jsonResponse({ upload }, 200);
    }
    case "complete": {
      requireEmptyJsonRequest(request);
      const file = await api.completeUpload({
        actor,
        attemptId: matched.attemptId,
      });
      return jsonResponse({ file }, 200);
    }
    case "abort": {
      requireEmptyJsonRequest(request);
      const result = await api.abortUpload({
        actor,
        attemptId: matched.attemptId,
      });
      return jsonResponse(result, 200);
    }
    case "listFiles":
      return listFilesResponse(api, actor, searchParams);
    case "file":
      return fileResponse(api, actor, matched.fileId, request.method);
    case "prepareDownload": {
      const input = await parseDownloadRequest(request);
      const result = await api.prepareFileDownload({
        actor,
        fileId: matched.fileId,
        delivery: input.delivery,
      });
      return jsonResponse(result, 200);
    }
  }
}

async function listFilesResponse<TRouter extends FilepackRouter>(
  api: FilepackApi<TRouter>,
  actor: FilepackActor,
  searchParams: URLSearchParams,
): Promise<Response> {
  const cursor = getOptionalQuery(searchParams, "cursor");
  const rawLimit = getOptionalQuery(searchParams, "limit");
  const limit = rawLimit === undefined ? undefined : parseLimit(rawLimit);
  const result = await api.listFiles({ actor, cursor, limit });
  return jsonResponse(result, 200);
}

async function fileResponse<TRouter extends FilepackRouter>(
  api: FilepackApi<TRouter>,
  actor: FilepackActor,
  fileId: string,
  method: string,
): Promise<Response> {
  if (method === "DELETE") {
    const result = await api.deleteFile({ actor, fileId });
    return jsonResponse(result, 200);
  }
  const file = await api.getFile({ actor, fileId });
  return jsonResponse({ file }, 200);
}

async function createPlans<TRouter extends FilepackRouter>(
  api: FilepackApi<TRouter>,
  actor: FilepackActor,
  input: UploadPlanRequest,
): Promise<readonly UploadPlan[]> {
  type RouteName = keyof TRouter & string;
  return api.createUploadPlans({
    actor,
    route: input.route as RouteName,
    routeInput: input.routeInput as RouteInput<TRouter[RouteName]>,
    files: input.files,
  });
}

async function authenticate(
  auth: AuthHook,
  request: Request,
): Promise<FilepackActor> {
  let actor: FilepackActor | null;
  try {
    actor = await auth(request);
  } catch (cause) {
    throw new FilepackError("INTERNAL_ERROR", { cause });
  }
  if (actor === null) {
    throw new FilepackError("UNAUTHENTICATED");
  }
  validateActor(actor);
  return actor;
}

async function putUploadContent(
  records: FileRecordStore,
  storage: ObjectStorage,
  request: Request,
  attemptId: string,
): Promise<Response> {
  const attempt = await getActiveAttempt(records, attemptId);
  if (attempt === null || Date.parse(attempt.expiresAt) <= Date.now()) {
    throw new FilepackError("UPLOAD_ATTEMPT_NOT_FOUND");
  }
  const capability = request.headers.get(UPLOAD_CAPABILITY_HEADER);
  const contentType = request.headers.get("content-type");
  const body = request.body;
  if (
    capability === null ||
    capability.length === 0 ||
    contentType === null ||
    contentType !== attempt.expectedContentType ||
    (body === null && attempt.expectedSize !== 0)
  ) {
    throw new FilepackError("INVALID_REQUEST");
  }
  try {
    await storage.writeObject({
      capability,
      contentType: attempt.expectedContentType,
      body: body ?? emptyReadableStream(),
    });
  } catch (cause) {
    throw asStorageError(cause);
  }
  return new Response(null, { status: 204 });
}

function emptyReadableStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  });
}

async function putUploadPartContent(
  records: FileRecordStore,
  storage: ObjectStorage,
  request: Request,
  attemptId: string,
  partNumber: number,
): Promise<Response> {
  const attempt = await getActiveAttempt(records, attemptId);
  if (
    attempt === null ||
    attempt.transferKind !== "multipart" ||
    attempt.multipartSessionId === undefined ||
    partNumber > attempt.partCount ||
    Date.parse(attempt.expiresAt) <= Date.now()
  ) {
    throw new FilepackError("UPLOAD_ATTEMPT_NOT_FOUND");
  }
  const capability = request.headers.get(UPLOAD_CAPABILITY_HEADER);
  const contentType = request.headers.get("content-type");
  if (
    capability === null ||
    capability.length === 0 ||
    contentType !== attempt.expectedContentType ||
    request.body === null ||
    storage.multipart === undefined
  ) {
    throw new FilepackError("INVALID_REQUEST");
  }
  let result: { readonly etag: string };
  try {
    result = await storage.multipart.writeMultipartPart({
      capability,
      objectKey: attempt.objectKey,
      sessionId: attempt.multipartSessionId,
      partNumber,
      contentType: attempt.expectedContentType,
      body: request.body,
    });
  } catch (cause) {
    throw asStorageError(cause);
  }
  if (result.etag.length === 0 || /[\r\n]/u.test(result.etag)) {
    throw new FilepackError("STORAGE_UNAVAILABLE");
  }
  return new Response(null, { status: 204, headers: { etag: result.etag } });
}

async function getActiveAttempt(
  records: FileRecordStore,
  attemptId: string,
): Promise<ActiveUploadAttempt | null> {
  try {
    return await records.getActiveAttemptForTransfer({ attemptId });
  } catch (cause) {
    throw asRecordStoreError(cause);
  }
}

async function getDownloadContent(
  storage: ObjectStorage,
  request: Request,
  capability: string,
): Promise<Response> {
  const range = parseRange(request.headers.get("range"));
  let download;
  try {
    download = await storage.openDownload({ capability, range });
  } catch (cause) {
    throw asStorageError(cause);
  }
  if (download === null) {
    throw new FilepackError("DOWNLOAD_UNAVAILABLE");
  }
  if (!Number.isSafeInteger(download.size) || download.size < 0) {
    throw new FilepackError("STORAGE_UNAVAILABLE");
  }
  if (download.delivery !== "attachment" && download.delivery !== "inline") {
    throw new FilepackError("STORAGE_UNAVAILABLE");
  }
  const contentRange = download.contentRange;
  if (
    contentRange !== undefined &&
    (!Number.isSafeInteger(contentRange.start) ||
      !Number.isSafeInteger(contentRange.end) ||
      !Number.isSafeInteger(contentRange.total) ||
      contentRange.start < 0 ||
      contentRange.end < contentRange.start ||
      contentRange.end >= contentRange.total ||
      contentRange.total < 0 ||
      download.size !== contentRange.end - contentRange.start + 1)
  ) {
    throw new FilepackError("STORAGE_UNAVAILABLE");
  }
  return new Response(download.body, {
    status: contentRange === undefined ? 200 : 206,
    headers: {
      "accept-ranges": "bytes",
      "cache-control": "private, no-store",
      "content-disposition": `${download.delivery}; filename="download"`,
      "content-length": String(download.size),
      "content-type": safeDownloadContentType(download.contentType),
      "x-content-type-options": "nosniff",
      ...(contentRange === undefined
        ? {}
        : {
            "content-range": `bytes ${contentRange.start}-${contentRange.end}/${contentRange.total}`,
          }),
    },
  });
}

async function parseDownloadRequest(
  request: Request,
): Promise<{ readonly delivery?: DownloadDelivery }> {
  requireJsonContentType(request);
  if (request.body === null) {
    return {};
  }
  const value = await readJson(request);
  if (
    !isObject(value) ||
    Object.keys(value).length !== 1 ||
    (value.delivery !== "attachment" && value.delivery !== "inline")
  ) {
    throw new FilepackError("INVALID_REQUEST");
  }
  return { delivery: value.delivery };
}

function parseRange(value: string | null): DownloadRange | undefined {
  if (value === null) {
    return undefined;
  }
  const match = /^bytes=(\d*)-(\d*)$/u.exec(value);
  if (match === null || (match[1] === "" && match[2] === "")) {
    throw new FilepackError("RANGE_NOT_SATISFIABLE");
  }
  const startText = match[1] ?? "";
  const endText = match[2] ?? "";
  if (startText === "") {
    const length = parseRangeInteger(endText);
    if (length === 0) {
      throw new FilepackError("RANGE_NOT_SATISFIABLE");
    }
    return { kind: "suffix", length };
  }
  const start = parseRangeInteger(startText);
  const end = endText === "" ? undefined : parseRangeInteger(endText);
  if (end !== undefined && end < start) {
    throw new FilepackError("RANGE_NOT_SATISFIABLE");
  }
  return { kind: "from", start, end };
}

function parseRangeInteger(value: string): number {
  const parsed = Number(value);
  if (!/^[0-9]+$/u.test(value) || !Number.isSafeInteger(parsed)) {
    throw new FilepackError("RANGE_NOT_SATISFIABLE");
  }
  return parsed;
}

function safeDownloadContentType(contentType: string | null): string {
  if (
    contentType !== null &&
    contentType.length <= 1_024 &&
    /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(
      contentType,
    )
  ) {
    return contentType.toLowerCase();
  }
  return "application/octet-stream";
}

function parseUrl(value: string): URL {
  try {
    return new URL(value);
  } catch (cause) {
    throw new FilepackError("INVALID_REQUEST", { cause });
  }
}

function matchRoute(pathname: string, basePath: string): MatchedRoute {
  const collection = matchCollectionRoute(pathname, basePath);
  if (collection !== null) {
    return collection;
  }
  const prefix = `${basePath}/`;
  if (!pathname.startsWith(prefix)) {
    throw new FilepackError("HTTP_ROUTE_NOT_FOUND");
  }
  const rawSegments = pathname.slice(prefix.length).split("/");
  const download = matchDownloadRoute(rawSegments);
  if (download !== null) {
    return download;
  }
  const segments = rawSegments.map(decodePathSegment);
  const upload = matchUploadRoute(segments);
  if (upload !== null) {
    return upload;
  }
  const file = matchFileRoute(segments);
  if (file !== null) {
    return file;
  }
  throw new FilepackError("HTTP_ROUTE_NOT_FOUND");
}

function matchCollectionRoute(
  pathname: string,
  basePath: string,
): MatchedRoute | null {
  const kind = new Map<string, "createPlans" | "listFiles">([
    [`${basePath}/uploads`, "createPlans"],
    [`${basePath}/files`, "listFiles"],
  ]).get(pathname);
  return kind === undefined ? null : { kind };
}

function matchDownloadRoute(
  rawSegments: readonly string[],
): MatchedRoute | null {
  if (rawSegments[0] !== "downloads") {
    return null;
  }
  if (rawSegments.length !== 2) {
    throw new FilepackError("INVALID_REQUEST");
  }
  return {
    kind: "downloadContent",
    capability: decodeDownloadCapability(rawSegments[1]),
  };
}

function matchUploadRoute(segments: readonly string[]): MatchedRoute | null {
  if (segments[0] !== "uploads") {
    return null;
  }
  const attemptId = requireId(segments[1]);
  if (segments.length === 2) {
    return { kind: "uploadStatus", attemptId };
  }
  if (
    segments.length === 5 &&
    segments[2] === "parts" &&
    segments[4] === "content"
  ) {
    return {
      kind: "uploadPartContent",
      attemptId,
      partNumber: parsePartNumber(segments[3]),
    };
  }
  if (segments.length === 4 && segments[2] === "parts") {
    if (segments[3] === "prepare") {
      return { kind: "prepareParts", attemptId };
    }
    if (segments[3] === "record") {
      return { kind: "recordParts", attemptId };
    }
    return null;
  }
  if (segments.length !== 3) {
    return null;
  }
  switch (segments[2]) {
    case "content":
      return { kind: "uploadContent", attemptId };
    case "complete":
      return { kind: "complete", attemptId };
    case "abort":
      return { kind: "abort", attemptId };
    default:
      return null;
  }
}

function matchFileRoute(segments: readonly string[]): MatchedRoute | null {
  if (segments[0] !== "files") {
    return null;
  }
  const fileId = requireId(segments[1]);
  if (segments.length === 2) {
    return { kind: "file", fileId };
  }
  if (segments.length === 3 && segments[2] === "download") {
    return { kind: "prepareDownload", fileId };
  }
  return null;
}

function decodeDownloadCapability(value: string | undefined): string {
  if (value === undefined || !value.startsWith("v1.")) {
    throw new FilepackError("INVALID_REQUEST");
  }
  const encoded = value.slice(3);
  if (encoded.length === 0) {
    throw new FilepackError("INVALID_REQUEST");
  }
  let capability: string;
  try {
    capability = decodeURIComponent(encoded);
  } catch (cause) {
    throw new FilepackError("INVALID_REQUEST", { cause });
  }
  if (capability.length === 0) {
    throw new FilepackError("INVALID_REQUEST");
  }
  return capability;
}

function decodePathSegment(value: string): string {
  try {
    const decoded = decodeURIComponent(value);
    if (
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded === "." ||
      decoded === ".."
    ) {
      throw new FilepackError("INVALID_REQUEST");
    }
    return decoded;
  } catch (cause) {
    if (isFilepackError(cause)) {
      throw cause;
    }
    throw new FilepackError("INVALID_REQUEST", { cause });
  }
}

function requireId(value: string | undefined): string {
  if (value === undefined || value.length === 0) {
    throw new FilepackError("HTTP_ROUTE_NOT_FOUND");
  }
  return value;
}

function assertQuery(route: MatchedRoute, searchParams: URLSearchParams): void {
  const allowed =
    route.kind === "listFiles"
      ? new Set(["cursor", "limit"])
      : new Set<string>();
  const seen = new Set<string>();
  for (const [name] of searchParams) {
    if (!allowed.has(name) || seen.has(name)) {
      throw new FilepackError("INVALID_REQUEST");
    }
    seen.add(name);
  }
}

function getOptionalQuery(
  searchParams: URLSearchParams,
  name: string,
): string | undefined {
  const value = searchParams.get(name);
  return value === null ? undefined : value;
}

function parseLimit(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new FilepackError("INVALID_REQUEST");
  }
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit > 100) {
    throw new FilepackError("INVALID_REQUEST");
  }
  return limit;
}

function assertMethod(route: MatchedRoute, method: string): void {
  const allowed = allowedMethods(route);
  if (!allowed.includes(method)) {
    throw new MethodNotAllowedError(allowed);
  }
}

function allowedMethods(route: MatchedRoute): readonly string[] {
  switch (route.kind) {
    case "createPlans":
    case "complete":
    case "abort":
    case "prepareParts":
    case "recordParts":
    case "prepareDownload":
      return ["POST"];
    case "uploadContent":
    case "uploadPartContent":
      return ["PUT"];
    case "uploadStatus":
    case "listFiles":
    case "downloadContent":
      return ["GET"];
    case "file":
      return ["GET", "DELETE"];
  }
}

function parsePartNumber(value: string | undefined): number {
  if (value === undefined || !/^[1-9][0-9]*$/u.test(value)) {
    throw new FilepackError("UPLOAD_PART_INVALID");
  }
  const partNumber = Number(value);
  if (!Number.isSafeInteger(partNumber) || partNumber > 10_000) {
    throw new FilepackError("UPLOAD_PART_INVALID");
  }
  return partNumber;
}

class MethodNotAllowedError extends FilepackError {
  readonly allow: string;

  constructor(methods: readonly string[]) {
    super("METHOD_NOT_ALLOWED");
    this.allow = methods.join(", ");
  }
}

function requireJsonContentType(request: Request): void {
  const value = request.headers.get("content-type");
  if (
    value === null ||
    value.split(";", 1)[0]?.trim().toLowerCase() !== JSON_CONTENT_TYPE
  ) {
    throw new FilepackError("INVALID_REQUEST");
  }
}

function rejectOperationBody(request: Request): void {
  if (request.body !== null) {
    throw new FilepackError("INVALID_REQUEST");
  }
}

function requireEmptyJsonRequest(request: Request): void {
  requireJsonContentType(request);
  rejectOperationBody(request);
}

async function parseUploadPlanRequest(
  request: Request,
): Promise<UploadPlanRequest> {
  const value = await readJson(request);
  if (!isObject(value)) {
    throw new FilepackError("INVALID_REQUEST");
  }
  const allowed = new Set(["route", "routeInput", "files"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new FilepackError("INVALID_REQUEST");
  }
  if (
    typeof value.route !== "string" ||
    value.route.length === 0 ||
    !Array.isArray(value.files)
  ) {
    throw new FilepackError("INVALID_REQUEST");
  }
  return {
    route: value.route,
    routeInput: value.routeInput,
    files: value.files as readonly UploadFileDescriptor[],
  };
}

async function parsePreparePartsRequest(
  request: Request,
): Promise<readonly number[]> {
  const value = await readJson(request);
  if (
    !isObject(value) ||
    Object.keys(value).some((key) => key !== "partNumbers") ||
    !Array.isArray(value.partNumbers)
  ) {
    throw new FilepackError("INVALID_REQUEST");
  }
  return value.partNumbers as readonly number[];
}

async function parseRecordPartsRequest(
  request: Request,
): Promise<readonly { readonly partNumber: number; readonly etag: string }[]> {
  const value = await readJson(request);
  if (
    !isObject(value) ||
    Object.keys(value).some((key) => key !== "parts") ||
    !Array.isArray(value.parts) ||
    value.parts.some(
      (part) =>
        !isObject(part) ||
        Object.keys(part).some(
          (key) => key !== "partNumber" && key !== "etag",
        ) ||
        typeof part.partNumber !== "number" ||
        typeof part.etag !== "string",
    )
  ) {
    throw new FilepackError("INVALID_REQUEST");
  }
  return value.parts as readonly {
    readonly partNumber: number;
    readonly etag: string;
  }[];
}

async function readJson(request: Request): Promise<unknown> {
  validateDeclaredJsonLength(request.headers.get("content-length"));
  if (request.body === null) {
    throw new FilepackError("INVALID_REQUEST");
  }
  const bytes = await readBoundedJsonBody(request.body);
  return parseJsonText(decodeJsonUtf8(bytes));
}

function validateDeclaredJsonLength(declaredLength: string | null): void {
  if (
    declaredLength !== null &&
    (!/^[0-9]+$/.test(declaredLength) ||
      Number(declaredLength) > MAX_JSON_BODY_BYTES)
  ) {
    throw new FilepackError("INVALID_REQUEST");
  }
}

async function readBoundedJsonBody(
  body: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      size += result.value.byteLength;
      if (size > MAX_JSON_BODY_BYTES) {
        await reader.cancel();
        throw new FilepackError("INVALID_REQUEST");
      }
      chunks.push(result.value);
    }
  } catch (cause) {
    if (isFilepackError(cause)) {
      throw cause;
    }
    throw new FilepackError("INVALID_REQUEST", { cause });
  }
  return concatenateBytes(chunks, size);
}

function concatenateBytes(
  chunks: readonly Uint8Array[],
  size: number,
): Uint8Array {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function decodeJsonUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (cause) {
    throw new FilepackError("INVALID_REQUEST", { cause });
  }
}

function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new FilepackError("INVALID_REQUEST", { cause });
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonResponse(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value), { status, headers: JSON_HEADERS });
}

function errorResponse(error: FilepackError): Response {
  const headers = new Headers(JSON_HEADERS);
  if (error instanceof MethodNotAllowedError) {
    headers.set("allow", error.allow);
  }
  return new Response(
    JSON.stringify({
      error: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
      },
    }),
    { status: ERROR_STATUS[error.code], headers },
  );
}

function normalizeHandlerError(cause: unknown): FilepackError {
  return isFilepackError(cause)
    ? cause
    : new FilepackError("INTERNAL_ERROR", { cause });
}
