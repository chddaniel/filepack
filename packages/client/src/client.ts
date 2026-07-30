import type { FilepackFile, FilepackRouter } from "@filepack/core";
import { abortableDelay } from "./abort.js";
import {
  ClientProtocol,
  type SingleUploadTarget,
  type UploadPartTarget,
  type UploadPlan,
  type UploadStatus,
} from "./protocol.js";
import {
  FilepackClientError,
  type FilepackClient,
  type FilepackClientOptions,
  type ResumeUploadInput,
  type UploadInput,
  type UploadProgressEvent,
  type UploadProgressPhase,
  type UploadResult,
  type UploadSource,
  type UploadTask,
} from "./types.js";
import {
  TransferInterruptedError,
  XhrHttpError,
  uploadBlobWithXhr,
  type TransferInterruption,
  type XhrControl,
} from "./xhr.js";

const DEFAULT_BASE_PATH = "/api/filepack";
const DEFAULT_FILE_CONCURRENCY = 3;
const DEFAULT_PART_CONCURRENCY = 4;
const MAX_CONCURRENCY = 32;
const MAX_TRANSFER_RETRIES = 2;
const RETRY_DELAY_MS = 250;

interface NormalizedSource {
  readonly source: UploadSource;
  readonly blob: Blob;
  readonly name: string;
}

interface ClientRuntime {
  readonly protocol: ClientProtocol;
  readonly xhrFactory: () => XMLHttpRequest;
  readonly maxConcurrentFiles: number;
  readonly maxConcurrentParts: number;
}

/** Creates a browser-only headless client with type-only router inference. */
export function createFilepackClient<TRouter extends FilepackRouter>(
  options: FilepackClientOptions = {},
): FilepackClient<TRouter> {
  const basePath = normalizeBasePath(options.basePath);
  const controlFetch = options.controlFetch ?? globalThis.fetch;
  const xhrFactory = options.xhrFactory ?? defaultXhrFactory;
  if (typeof controlFetch !== "function" || typeof xhrFactory !== "function") {
    throw new FilepackClientError("INVALID_CLIENT_CONFIGURATION");
  }
  const runtime: ClientRuntime = {
    protocol: new ClientProtocol({
      basePath,
      fetch: controlFetch,
      controlHeaders: options.controlHeaders,
    }),
    xhrFactory,
    maxConcurrentFiles: concurrency(
      options.maxConcurrentFiles,
      DEFAULT_FILE_CONCURRENCY,
    ),
    maxConcurrentParts: concurrency(
      options.maxConcurrentParts,
      DEFAULT_PART_CONCURRENCY,
    ),
  };

  return {
    upload(input) {
      return createNewUploadTask(runtime, input);
    },
    resumeUpload(input) {
      return createResumeTask(runtime, input);
    },
  };
}

function createNewUploadTask<
  TRouter extends FilepackRouter,
  TRoute extends keyof TRouter & string,
>(runtime: ClientRuntime, input: UploadInput<TRouter, TRoute>): UploadTask {
  const controller = new TaskController(
    runtime.maxConcurrentParts,
    input.signal,
  );
  const result = runNewUpload(runtime, controller, input).finally(() => {
    controller.settle();
  });
  return controller.bind(result);
}

function createResumeTask(
  runtime: ClientRuntime,
  input: ResumeUploadInput,
): UploadTask {
  const controller = new TaskController(
    runtime.maxConcurrentParts,
    input.signal,
  );
  const result = runResume(runtime, controller, input).finally(() => {
    controller.settle();
  });
  return controller.bind(result);
}

async function runNewUpload<
  TRouter extends FilepackRouter,
  TRoute extends keyof TRouter & string,
>(
  runtime: ClientRuntime,
  controller: TaskController,
  input: UploadInput<TRouter, TRoute>,
): Promise<readonly UploadResult[]> {
  let sources: readonly NormalizedSource[];
  try {
    sources = input.files.map(normalizeSource);
  } catch (cause) {
    const error = toClientError(cause);
    return input.files.map((source) => ({ status: "failed", source, error }));
  }
  if (sources.length === 0) {
    return [];
  }

  const progress = sources.map(
    (source, index) =>
      new ProgressTracker(index, source, input.onProgress, controller),
  );
  for (const tracker of progress) {
    tracker.emit("planning");
  }
  if (controller.cancelled) {
    return sources.map((source) => cancelledBeforePlan(source.source));
  }

  let plans: readonly UploadPlan[];
  try {
    plans = await runtime.protocol.createPlans(
      {
        route: input.route,
        routeInput: input.input,
        files: sources.map((source) => ({
          name: source.name,
          type: source.blob.type,
          size: source.blob.size,
        })),
      },
      controller.controlSignal,
    );
  } catch (cause) {
    const error = controller.cancelled
      ? new FilepackClientError("UPLOAD_CANCELLED")
      : toClientError(cause);
    for (const tracker of progress) {
      tracker.emit("failed");
    }
    return sources.map((source) => ({
      status: "failed",
      source: source.source,
      error,
    }));
  }
  if (plans.length !== sources.length) {
    const error = new FilepackClientError("CLIENT_PROTOCOL_ERROR");
    return sources.map((source, index) => {
      progress[index]?.emit("failed");
      return { status: "failed", source: source.source, error };
    });
  }

  return mapConcurrent(
    sources,
    runtime.maxConcurrentFiles,
    async (source, index) => {
      const plan = plans[index];
      const tracker = progress[index];
      if (plan === undefined || tracker === undefined) {
        return {
          status: "failed",
          source: source.source,
          error: new FilepackClientError("CLIENT_PROTOCOL_ERROR"),
        };
      }
      tracker.attemptId = plan.attemptId;
      if (controller.cancelled) {
        return abortAttempt(
          runtime,
          controller,
          tracker,
          source,
          plan.attemptId,
        );
      }
      if (plan.target.kind === "multipart") {
        return runMultipart(
          runtime,
          controller,
          tracker,
          source,
          plan.attemptId,
          {
            partSize: plan.target.partSize,
            partCount: plan.target.partCount,
            completedPartNumbers: [],
          },
        );
      }
      return runSingle(runtime, controller, tracker, source, {
        ...plan,
        target: plan.target,
      });
    },
  );
}

async function runSingle(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  source: NormalizedSource,
  plan: UploadPlan & { readonly target: SingleUploadTarget },
): Promise<UploadResult> {
  try {
    let ambiguous = false;
    for (let attempt = 0; attempt <= MAX_TRANSFER_RETRIES; attempt += 1) {
      const outcome = await runSingleAttempt(
        runtime,
        controller,
        tracker,
        source,
        plan,
        attempt,
        ambiguous,
      );
      if (outcome.kind === "completed") {
        return completedResult(tracker, source, plan.attemptId, outcome.file);
      }
      if (outcome.kind === "failed") {
        return failedUploadResult(
          tracker,
          source,
          plan.attemptId,
          outcome.error,
        );
      }
      ambiguous = true;
      if (!outcome.consumesAttempt) {
        attempt -= 1;
      }
      if (outcome.delayMilliseconds > 0) {
        await abortableDelay(
          outcome.delayMilliseconds,
          controller.controlSignal,
        );
      }
    }
  } catch (cause) {
    if (isTaskCancellation(controller, cause)) {
      return abortAttempt(runtime, controller, tracker, source, plan.attemptId);
    }
    return failedUploadResult(
      tracker,
      source,
      plan.attemptId,
      toClientError(cause),
    );
  }
  return failedUploadResult(
    tracker,
    source,
    plan.attemptId,
    new FilepackClientError("UPLOAD_TRANSFER_FAILED", {
      retryable: true,
    }),
  );
}

type SingleAttemptOutcome =
  | { readonly kind: "completed"; readonly file: FilepackFile }
  | { readonly kind: "failed"; readonly error: FilepackClientError }
  | {
      readonly kind: "retry";
      readonly consumesAttempt: boolean;
      readonly delayMilliseconds: number;
    };

async function runSingleAttempt(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  source: NormalizedSource,
  plan: UploadPlan & { readonly target: SingleUploadTarget },
  attempt: number,
  ambiguous: boolean,
): Promise<SingleAttemptOutcome> {
  try {
    await controller.checkpoint();
    const recovered = ambiguous
      ? await tryCompletion(runtime, controller, tracker, plan)
      : null;
    if (recovered !== null) {
      return { kind: "completed", file: recovered };
    }
    await transferSingle(runtime, controller, tracker, source, plan.target);
    const file = await complete(runtime, controller, tracker, plan.attemptId);
    return { kind: "completed", file };
  } catch (cause) {
    return handleSingleAttemptFailure(
      runtime,
      controller,
      tracker,
      plan.attemptId,
      attempt,
      cause,
    );
  }
}

async function transferSingle(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  source: NormalizedSource,
  target: SingleUploadTarget,
): Promise<void> {
  tracker.emit("uploading");
  await uploadBlobWithXhr({
    xhrFactory: runtime.xhrFactory,
    control: controller,
    url: target.url,
    method: target.method,
    headers: target.headers,
    blob: source.blob,
    onProgress(loaded) {
      tracker.observeTransferred(loaded);
    },
  });
  tracker.observeTransferred(source.blob.size);
}

async function handleSingleAttemptFailure(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  attemptId: string,
  attempt: number,
  cause: unknown,
): Promise<SingleAttemptOutcome> {
  if (cause instanceof TransferInterruptedError) {
    if (cause.reason === "cancelled") {
      throw cause;
    }
    tracker.emit("paused");
    await controller.checkpoint();
    return { kind: "retry", consumesAttempt: false, delayMilliseconds: 0 };
  }
  if (controller.cancelled) {
    throw cause;
  }
  if (cause instanceof XhrHttpError && cause.status === 412) {
    const file = await complete(runtime, controller, tracker, attemptId);
    return { kind: "completed", file };
  }
  const error = toClientError(cause);
  if (!error.retryable || attempt === MAX_TRANSFER_RETRIES) {
    return { kind: "failed", error };
  }
  return {
    kind: "retry",
    consumesAttempt: true,
    delayMilliseconds: RETRY_DELAY_MS * 2 ** attempt,
  };
}

function failedUploadResult(
  tracker: ProgressTracker,
  source: NormalizedSource,
  attemptId: string,
  error: FilepackClientError,
): UploadResult {
  tracker.emit("failed");
  return { status: "failed", source: source.source, attemptId, error };
}

function isTaskCancellation(
  controller: TaskController,
  cause: unknown,
): boolean {
  return (
    controller.cancelled ||
    (cause instanceof TransferInterruptedError && cause.reason === "cancelled")
  );
}

async function tryCompletion(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  plan: UploadPlan,
): Promise<FilepackFile | null> {
  try {
    return await complete(runtime, controller, tracker, plan.attemptId);
  } catch (cause) {
    const error = toClientError(cause);
    if (error.code === "OBJECT_NOT_READY" && error.retryable) {
      return null;
    }
    throw error;
  }
}

async function complete(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  attemptId: string,
): Promise<FilepackFile> {
  await controller.checkpoint();
  tracker.emit("completing");
  return runtime.protocol.complete(attemptId, controller.controlSignal);
}

function completedResult(
  tracker: ProgressTracker,
  source: NormalizedSource,
  attemptId: string,
  file: FilepackFile,
): UploadResult {
  tracker.confirm(source.blob.size);
  tracker.emit("completed");
  return { status: "completed", source: source.source, attemptId, file };
}

async function abortAttempt(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  source: NormalizedSource,
  attemptId: string,
): Promise<UploadResult> {
  tracker.emit("aborting");
  try {
    await runtime.protocol.abort(attemptId);
    tracker.emit("aborted");
    return { status: "aborted", source: source.source, attemptId };
  } catch (cause) {
    tracker.emit("failed");
    return {
      status: "failed",
      source: source.source,
      attemptId,
      error: new FilepackClientError("UPLOAD_ABORT_UNCONFIRMED", {
        retryable: true,
        cause: toClientError(cause),
      }),
    };
  }
}

interface MultipartGeometry {
  readonly partSize: number;
  readonly partCount: number;
  readonly completedPartNumbers: readonly number[];
}

interface PartReceipt {
  readonly partNumber: number;
  readonly etag: string;
}

interface PartOutcome {
  readonly partNumber: number;
  readonly receipt?: PartReceipt;
  readonly error?: unknown;
}

async function runMultipart(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  source: NormalizedSource,
  attemptId: string,
  geometry: MultipartGeometry,
): Promise<UploadResult> {
  try {
    validateMultipartGeometry(source.blob.size, geometry);
    const completed = new Set(geometry.completedPartNumbers);
    tracker.setConfirmed(completedBytes(completed, source.blob.size, geometry));

    while (completed.size < geometry.partCount) {
      await controller.checkpoint();
      const missing = missingPartNumbers(completed, geometry.partCount).slice(
        0,
        16,
      );
      const status = await uploadPartBatch(
        runtime,
        controller,
        tracker,
        source,
        attemptId,
        geometry,
        missing,
      );
      if (status.state === "completed") {
        validateRecoveredFile(source, status.file);
        return completedResult(tracker, source, attemptId, status.file);
      }
      if (status.state === "terminal") {
        throw terminalStatusError(status.status);
      }
      validateRecoveredSource(source, status);
      if (status.transfer.kind !== "multipart") {
        throw new FilepackClientError("CLIENT_PROTOCOL_ERROR");
      }
      validateSameGeometry(geometry, status.transfer);
      completed.clear();
      for (const partNumber of status.transfer.completedPartNumbers) {
        completed.add(partNumber);
      }
      tracker.setConfirmed(
        completedBytes(completed, source.blob.size, geometry),
      );
    }

    const file = await completeMultipartWithRecovery(
      runtime,
      controller,
      tracker,
      source,
      attemptId,
    );
    return completedResult(tracker, source, attemptId, file);
  } catch (cause) {
    if (
      controller.cancelled ||
      (cause instanceof TransferInterruptedError &&
        cause.reason === "cancelled")
    ) {
      return abortAttempt(runtime, controller, tracker, source, attemptId);
    }
    tracker.emit("failed");
    return {
      status: "failed",
      source: source.source,
      attemptId,
      error: toClientError(cause),
    };
  }
}

async function uploadPartBatch(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  source: NormalizedSource,
  attemptId: string,
  geometry: MultipartGeometry,
  requestedPartNumbers: readonly number[],
): Promise<UploadStatus> {
  let remaining = [...requestedPartNumbers];
  const retryCounts = new Map<number, number>();
  let latestStatus: UploadStatus | undefined;

  while (remaining.length > 0) {
    const outcomes = await uploadPreparedParts(
      runtime,
      controller,
      tracker,
      source,
      attemptId,
      geometry,
      remaining,
    );
    const recorded = await recordSuccessfulParts(
      runtime,
      controller,
      tracker,
      source,
      attemptId,
      geometry,
      outcomes,
    );
    if (recorded !== undefined) {
      latestStatus = recorded;
      if (latestStatus.state !== "active") {
        return latestStatus;
      }
    }

    const failures = failedPartOutcomes(outcomes);
    if (failures.length === 0) {
      break;
    }
    const retry = await collectPartRetries(
      controller,
      tracker,
      retryCounts,
      failures,
    );
    const recovery = await recoverRetryParts(
      runtime,
      controller,
      tracker,
      source,
      attemptId,
      geometry,
      retry.partNumbers,
    );
    if (recovery.status !== undefined) {
      return recovery.status;
    }
    remaining = [...recovery.remaining];
    await waitForPartRetry(
      retry.paused,
      remaining,
      retryCounts,
      controller.controlSignal,
    );
  }

  return (
    latestStatus ?? runtime.protocol.status(attemptId, controller.controlSignal)
  );
}

async function uploadPreparedParts(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  source: NormalizedSource,
  attemptId: string,
  geometry: MultipartGeometry,
  partNumbers: readonly number[],
): Promise<readonly PartOutcome[]> {
  await controller.checkpoint();
  const targets = await runtime.protocol.prepareParts(
    attemptId,
    partNumbers,
    controller.controlSignal,
  );
  validatePreparedTargets(partNumbers, targets);
  return mapConcurrent(targets, targets.length, async (target) =>
    uploadPreparedPart(runtime, controller, tracker, source, geometry, target),
  );
}

async function uploadPreparedPart(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  source: NormalizedSource,
  geometry: MultipartGeometry,
  target: UploadPartTarget,
): Promise<PartOutcome> {
  const partNumber = target.partNumber;
  try {
    return await controller.runPart(async () => {
      const blob = slicePart(source.blob, geometry, partNumber);
      tracker.emit("uploading");
      const result = await uploadBlobWithXhr({
        xhrFactory: runtime.xhrFactory,
        control: controller,
        url: target.url,
        method: target.method,
        headers: target.headers,
        blob,
        onProgress(loaded) {
          tracker.observePart(partNumber, loaded);
        },
      });
      const etag = validateEtag(result.etag);
      tracker.partSucceeded(partNumber, blob.size);
      return { partNumber, receipt: { partNumber, etag } };
    });
  } catch (error) {
    tracker.partFailed(partNumber);
    return { partNumber, error };
  }
}

async function recordSuccessfulParts(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  source: NormalizedSource,
  attemptId: string,
  geometry: MultipartGeometry,
  outcomes: readonly PartOutcome[],
): Promise<UploadStatus | undefined> {
  const receipts = outcomes.flatMap((outcome) =>
    outcome.receipt === undefined ? [] : [outcome.receipt],
  );
  if (receipts.length === 0) {
    return undefined;
  }
  tracker.emit("recording");
  const status = await recordPartsWithRecovery(
    runtime,
    controller,
    source,
    attemptId,
    receipts,
  );
  if (status.state === "active") {
    const transfer = activeMultipartTransfer(status, geometry);
    tracker.confirmParts(
      transfer.completedPartNumbers,
      source.blob.size,
      geometry,
    );
  }
  return status;
}

function failedPartOutcomes(
  outcomes: readonly PartOutcome[],
): readonly PartOutcome[] {
  return outcomes.filter((outcome) => outcome.receipt === undefined);
}

interface PartRetrySelection {
  readonly partNumbers: readonly number[];
  readonly paused: boolean;
}

async function collectPartRetries(
  controller: TaskController,
  tracker: ProgressTracker,
  retryCounts: Map<number, number>,
  failures: readonly PartOutcome[],
): Promise<PartRetrySelection> {
  if (controller.cancelled) {
    throw new TransferInterruptedError("cancelled");
  }
  const paused = failures.some(isPausedPartOutcome);
  if (paused) {
    tracker.emit("paused");
    await controller.checkpoint();
  }
  return {
    partNumbers: failures.map((failure) =>
      selectPartRetry(failure, retryCounts),
    ),
    paused,
  };
}

function isPausedPartOutcome(outcome: PartOutcome): boolean {
  return (
    outcome.error instanceof TransferInterruptedError &&
    outcome.error.reason === "paused"
  );
}

function selectPartRetry(
  failure: PartOutcome,
  retryCounts: Map<number, number>,
): number {
  if (isPausedPartOutcome(failure)) {
    return failure.partNumber;
  }
  const error = multipartTransferError(failure.error);
  const count = retryCounts.get(failure.partNumber) ?? 0;
  if (!error.retryable || count >= MAX_TRANSFER_RETRIES) {
    throw error;
  }
  retryCounts.set(failure.partNumber, count + 1);
  return failure.partNumber;
}

type PartRetryRecovery =
  | { readonly status: UploadStatus; readonly remaining: readonly [] }
  | { readonly status?: undefined; readonly remaining: readonly number[] };

async function recoverRetryParts(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  source: NormalizedSource,
  attemptId: string,
  geometry: MultipartGeometry,
  retryPartNumbers: readonly number[],
): Promise<PartRetryRecovery> {
  const durable = await runtime.protocol.status(
    attemptId,
    controller.controlSignal,
  );
  if (durable.state !== "active") {
    return { status: durable, remaining: [] };
  }
  const transfer = activeMultipartTransfer(durable, geometry);
  tracker.confirmParts(
    transfer.completedPartNumbers,
    source.blob.size,
    geometry,
  );
  const durableParts = new Set(transfer.completedPartNumbers);
  return {
    remaining: retryPartNumbers.filter(
      (partNumber) => !durableParts.has(partNumber),
    ),
  };
}

function activeMultipartTransfer(
  status: Extract<UploadStatus, { readonly state: "active" }>,
  geometry: MultipartGeometry,
): Extract<
  Extract<UploadStatus, { readonly state: "active" }>["transfer"],
  { readonly kind: "multipart" }
> {
  if (status.transfer.kind !== "multipart") {
    throw new FilepackClientError("CLIENT_PROTOCOL_ERROR");
  }
  validateSameGeometry(geometry, status.transfer);
  return status.transfer;
}

async function waitForPartRetry(
  paused: boolean,
  remaining: readonly number[],
  retryCounts: ReadonlyMap<number, number>,
  signal: AbortSignal,
): Promise<void> {
  if (paused || remaining.length === 0) {
    return;
  }
  const highestRetry = Math.max(
    ...remaining.map((partNumber) => retryCounts.get(partNumber) ?? 0),
  );
  await abortableDelay(
    RETRY_DELAY_MS * 2 ** Math.max(0, highestRetry - 1),
    signal,
  );
}

async function recordPartsWithRecovery(
  runtime: ClientRuntime,
  controller: TaskController,
  source: NormalizedSource,
  attemptId: string,
  receipts: readonly PartReceipt[],
): Promise<UploadStatus> {
  try {
    return await runtime.protocol.recordParts(
      attemptId,
      receipts,
      controller.controlSignal,
    );
  } catch (cause) {
    const error = toClientError(cause);
    if (!error.retryable) {
      throw error;
    }
    const status = await runtime.protocol.status(
      attemptId,
      controller.controlSignal,
    );
    if (status.state !== "active") {
      return status;
    }
    validateRecoveredSource(source, status);
    if (status.transfer.kind !== "multipart") {
      throw new FilepackClientError("CLIENT_PROTOCOL_ERROR");
    }
    const completed = new Set(status.transfer.completedPartNumbers);
    if (receipts.every((receipt) => completed.has(receipt.partNumber))) {
      return status;
    }
    throw error;
  }
}

async function completeMultipartWithRecovery(
  runtime: ClientRuntime,
  controller: TaskController,
  tracker: ProgressTracker,
  source: NormalizedSource,
  attemptId: string,
): Promise<FilepackFile> {
  try {
    return await complete(runtime, controller, tracker, attemptId);
  } catch (cause) {
    const error = toClientError(cause);
    if (!error.retryable) {
      throw error;
    }
    const status = await runtime.protocol.status(
      attemptId,
      controller.controlSignal,
    );
    if (status.state === "completed") {
      validateRecoveredFile(source, status.file);
      return status.file;
    }
    if (status.state === "terminal") {
      throw terminalStatusError(status.status);
    }
    throw error;
  }
}

function validateRecoveredSource(
  source: NormalizedSource,
  status: Extract<UploadStatus, { readonly state: "active" }>,
): void {
  if (
    status.expectedSize !== source.blob.size ||
    status.expectedContentType !== source.blob.type.toLowerCase()
  ) {
    throw new FilepackClientError("INVALID_UPLOAD_SOURCE");
  }
}

function validateRecoveredFile(
  source: NormalizedSource,
  file: FilepackFile,
): void {
  if (
    file.size !== source.blob.size ||
    file.contentType !== source.blob.type.toLowerCase()
  ) {
    throw new FilepackClientError("INVALID_UPLOAD_SOURCE");
  }
}

function validateMultipartGeometry(
  size: number,
  geometry: MultipartGeometry,
): void {
  if (
    !Number.isSafeInteger(geometry.partSize) ||
    geometry.partSize <= 0 ||
    !Number.isSafeInteger(geometry.partCount) ||
    geometry.partCount <= 0 ||
    Math.ceil(size / geometry.partSize) !== geometry.partCount
  ) {
    throw new FilepackClientError("CLIENT_PROTOCOL_ERROR");
  }
  const seen = new Set<number>();
  for (const partNumber of geometry.completedPartNumbers) {
    if (
      !Number.isSafeInteger(partNumber) ||
      partNumber <= 0 ||
      partNumber > geometry.partCount ||
      seen.has(partNumber)
    ) {
      throw new FilepackClientError("CLIENT_PROTOCOL_ERROR");
    }
    seen.add(partNumber);
  }
}

function validateSameGeometry(
  expected: MultipartGeometry,
  actual: MultipartGeometry,
): void {
  if (
    expected.partSize !== actual.partSize ||
    expected.partCount !== actual.partCount
  ) {
    throw new FilepackClientError("CLIENT_PROTOCOL_ERROR");
  }
  const seen = new Set<number>();
  for (const partNumber of actual.completedPartNumbers) {
    if (
      !Number.isSafeInteger(partNumber) ||
      partNumber <= 0 ||
      partNumber > expected.partCount ||
      seen.has(partNumber)
    ) {
      throw new FilepackClientError("CLIENT_PROTOCOL_ERROR");
    }
    seen.add(partNumber);
  }
}

function slicePart(
  blob: Blob,
  geometry: MultipartGeometry,
  partNumber: number,
): Blob {
  const start = (partNumber - 1) * geometry.partSize;
  const end = Math.min(start + geometry.partSize, blob.size);
  if (start < 0 || start >= blob.size || end <= start) {
    throw new FilepackClientError("CLIENT_PROTOCOL_ERROR");
  }
  return blob.slice(start, end, blob.type);
}

function partSizeFor(
  size: number,
  geometry: MultipartGeometry,
  partNumber: number,
): number {
  const start = (partNumber - 1) * geometry.partSize;
  return Math.min(geometry.partSize, size - start);
}

function completedBytes(
  completed: ReadonlySet<number>,
  size: number,
  geometry: MultipartGeometry,
): number {
  let bytes = 0;
  for (const partNumber of completed) {
    bytes += partSizeFor(size, geometry, partNumber);
  }
  return bytes;
}

function missingPartNumbers(
  completed: ReadonlySet<number>,
  partCount: number,
): number[] {
  const missing: number[] = [];
  for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
    if (!completed.has(partNumber)) {
      missing.push(partNumber);
    }
  }
  return missing;
}

function validatePreparedTargets(
  requested: readonly number[],
  targets: readonly UploadPartTarget[],
): void {
  if (targets.length !== requested.length) {
    throw new FilepackClientError("CLIENT_PROTOCOL_ERROR");
  }
  const expected = new Set(requested);
  const seen = new Set<number>();
  for (const target of targets) {
    if (!expected.has(target.partNumber) || seen.has(target.partNumber)) {
      throw new FilepackClientError("CLIENT_PROTOCOL_ERROR");
    }
    seen.add(target.partNumber);
  }
}

function validateEtag(value: string | null): string {
  if (
    value === null ||
    value.length === 0 ||
    value.length > 1_024 ||
    /[^\u0020-\u007E]/u.test(value)
  ) {
    throw new FilepackClientError("UPLOAD_PART_ETAG_MISSING");
  }
  return value;
}

function multipartTransferError(value: unknown): FilepackClientError {
  if (value instanceof XhrHttpError) {
    return new FilepackClientError("UPLOAD_TRANSFER_FAILED", {
      retryable:
        value.status === 401 ||
        value.status === 403 ||
        value.status === 408 ||
        value.status === 429 ||
        value.status >= 500,
      cause: value,
    });
  }
  return toClientError(value);
}

function terminalStatusError(
  status: "failed" | "aborted" | "expired",
): FilepackClientError {
  const codes = {
    failed: "UPLOAD_ATTEMPT_FAILED",
    aborted: "UPLOAD_ATTEMPT_ABORTED",
    expired: "UPLOAD_ATTEMPT_EXPIRED",
  } as const;
  return new FilepackClientError(codes[status]);
}

async function runResume(
  runtime: ClientRuntime,
  controller: TaskController,
  input: ResumeUploadInput,
): Promise<readonly UploadResult[]> {
  let source: NormalizedSource;
  try {
    source = normalizeSource(input.file);
  } catch (cause) {
    return [
      {
        status: "failed",
        source: input.file,
        attemptId: input.attemptId,
        error: toClientError(cause),
      },
    ];
  }
  const tracker = new ProgressTracker(0, source, input.onProgress, controller);
  tracker.attemptId = input.attemptId;
  tracker.emit("planning");
  if (controller.cancelled) {
    return [
      await abortAttempt(runtime, controller, tracker, source, input.attemptId),
    ];
  }

  try {
    const status = await runtime.protocol.status(
      input.attemptId,
      controller.controlSignal,
    );
    if (status.state === "completed") {
      validateRecoveredFile(source, status.file);
      return [completedResult(tracker, source, input.attemptId, status.file)];
    }
    if (status.state === "terminal") {
      throw terminalStatusError(status.status);
    }
    validateRecoveredSource(source, status);
    if (status.transfer.kind === "single") {
      throw new FilepackClientError("UPLOAD_RESUME_UNSUPPORTED");
    }
    return [
      await runMultipart(
        runtime,
        controller,
        tracker,
        source,
        input.attemptId,
        status.transfer,
      ),
    ];
  } catch (cause) {
    if (
      controller.cancelled ||
      (cause instanceof TransferInterruptedError &&
        cause.reason === "cancelled")
    ) {
      return [
        await abortAttempt(
          runtime,
          controller,
          tracker,
          source,
          input.attemptId,
        ),
      ];
    }
    tracker.emit("failed");
    return [
      {
        status: "failed",
        source: source.source,
        attemptId: input.attemptId,
        error: toClientError(cause),
      },
    ];
  }
}

function cancelledBeforePlan(source: UploadSource): UploadResult {
  return {
    status: "failed",
    source,
    error: new FilepackClientError("UPLOAD_CANCELLED"),
  };
}

class TaskController implements XhrControl {
  readonly #active = new Set<XMLHttpRequest>();
  readonly #interruptions = new WeakMap<XMLHttpRequest, TransferInterruption>();
  readonly #pauseListeners = new Set<() => void>();
  readonly #partWaiters: (() => void)[] = [];
  readonly #partLimit: number;
  readonly #controlAbort = new AbortController();
  readonly #signal?: AbortSignal;
  readonly #signalListener: () => void;
  #paused = false;
  #cancelled = false;
  #settled = false;
  #partsInUse = 0;

  constructor(partLimit: number, signal: AbortSignal | undefined) {
    this.#partLimit = partLimit;
    this.#signal = signal;
    this.#signalListener = () => {
      this.cancel();
    };
    if (signal?.aborted === true) {
      this.#cancelled = true;
      this.#controlAbort.abort();
    } else {
      signal?.addEventListener("abort", this.#signalListener, { once: true });
    }
  }

  get cancelled(): boolean {
    return this.#cancelled;
  }

  get controlSignal(): AbortSignal {
    return this.#controlAbort.signal;
  }

  bind(result: Promise<readonly UploadResult[]>): UploadTask {
    return {
      result,
      pause: () => {
        this.pause();
      },
      resume: () => {
        this.resume();
      },
      cancel: () => {
        this.cancel();
      },
    };
  }

  register(xhr: XMLHttpRequest): void {
    this.#active.add(xhr);
  }

  unregister(xhr: XMLHttpRequest): void {
    this.#active.delete(xhr);
  }

  interruptionFor(xhr: XMLHttpRequest): TransferInterruption | null {
    return this.#interruptions.get(xhr) ?? null;
  }

  pause(): void {
    if (this.#settled || this.#cancelled || this.#paused) {
      return;
    }
    this.#paused = true;
    this.#abortActive("paused");
  }

  resume(): void {
    if (this.#settled || this.#cancelled || !this.#paused) {
      return;
    }
    this.#paused = false;
    for (const listener of this.#pauseListeners) {
      listener();
    }
    this.#pauseListeners.clear();
  }

  cancel(): void {
    if (this.#settled || this.#cancelled) {
      return;
    }
    this.#cancelled = true;
    this.#paused = false;
    this.#controlAbort.abort();
    this.#abortActive("cancelled");
    for (const listener of this.#pauseListeners) {
      listener();
    }
    this.#pauseListeners.clear();
    this.#wakePartWaiters();
  }

  async checkpoint(): Promise<void> {
    if (this.#cancelled) {
      throw new TransferInterruptedError("cancelled");
    }
    if (this.#paused) {
      await new Promise<void>((resolve) => {
        this.#pauseListeners.add(resolve);
      });
    }
    if (this.#cancelled) {
      throw new TransferInterruptedError("cancelled");
    }
  }

  async runPart<T>(operation: () => Promise<T>): Promise<T> {
    await this.checkpoint();
    while (this.#partsInUse >= this.#partLimit) {
      await new Promise<void>((resolve) => {
        this.#partWaiters.push(resolve);
      });
      await this.checkpoint();
    }
    this.#partsInUse += 1;
    try {
      await this.checkpoint();
      return await operation();
    } finally {
      this.#partsInUse -= 1;
      this.#partWaiters.shift()?.();
    }
  }

  settle(): void {
    this.#settled = true;
    this.#signal?.removeEventListener("abort", this.#signalListener);
    this.#pauseListeners.clear();
    this.#wakePartWaiters();
  }

  #abortActive(reason: TransferInterruption): void {
    for (const xhr of this.#active) {
      this.#interruptions.set(xhr, reason);
      xhr.abort();
    }
  }

  #wakePartWaiters(): void {
    for (const listener of this.#partWaiters.splice(0)) {
      listener();
    }
  }
}

class ProgressTracker {
  readonly #index: number;
  readonly #source: NormalizedSource;
  readonly #onProgress?: (event: UploadProgressEvent) => void;
  readonly #controller: TaskController;
  readonly #activePartBytes = new Map<number, number>();
  readonly #pendingPartBytes = new Map<number, number>();
  transferredBytes = 0;
  confirmedBytes = 0;
  attemptId?: string;

  constructor(
    index: number,
    source: NormalizedSource,
    onProgress: ((event: UploadProgressEvent) => void) | undefined,
    controller: TaskController,
  ) {
    this.#index = index;
    this.#source = source;
    this.#onProgress = onProgress;
    this.#controller = controller;
  }

  observeTransferred(bytes: number): void {
    this.transferredBytes = Math.max(
      this.transferredBytes,
      Math.min(this.#source.blob.size, bytes),
    );
    this.emit("uploading");
  }

  confirm(bytes: number): void {
    this.setConfirmed(bytes);
  }

  setConfirmed(bytes: number): void {
    this.confirmedBytes = Math.max(
      this.confirmedBytes,
      Math.min(this.#source.blob.size, bytes),
    );
    this.transferredBytes = Math.max(
      this.transferredBytes,
      this.confirmedBytes,
    );
  }

  observePart(partNumber: number, bytes: number): void {
    this.#activePartBytes.set(partNumber, bytes);
    this.#observeMultipartTotal();
    this.emit("uploading");
  }

  partSucceeded(partNumber: number, bytes: number): void {
    this.#activePartBytes.delete(partNumber);
    this.#pendingPartBytes.set(partNumber, bytes);
    this.#observeMultipartTotal();
  }

  partFailed(partNumber: number): void {
    this.#activePartBytes.delete(partNumber);
  }

  confirmParts(
    partNumbers: readonly number[],
    size: number,
    geometry: MultipartGeometry,
  ): void {
    for (const partNumber of partNumbers) {
      this.#pendingPartBytes.delete(partNumber);
    }
    this.setConfirmed(completedBytes(new Set(partNumbers), size, geometry));
  }

  emit(phase: UploadProgressPhase): void {
    if (phase === "paused" && this.#controller.cancelled) {
      return;
    }
    const totalBytes = this.#source.blob.size;
    try {
      this.#onProgress?.({
        index: this.#index,
        source: this.#source.source,
        ...(this.attemptId === undefined ? {} : { attemptId: this.attemptId }),
        phase,
        transferredBytes: this.transferredBytes,
        confirmedBytes: this.confirmedBytes,
        totalBytes,
        percentage:
          totalBytes === 0
            ? phase === "completed"
              ? 100
              : 0
            : Math.min(100, (this.transferredBytes / totalBytes) * 100),
      });
    } catch {
      // Observer failures never change upload lifecycle or settlement.
    }
  }

  #observeMultipartTotal(): void {
    let observed = this.confirmedBytes;
    for (const bytes of this.#pendingPartBytes.values()) {
      observed += bytes;
    }
    for (const bytes of this.#activePartBytes.values()) {
      observed += bytes;
    }
    this.transferredBytes = Math.max(
      this.transferredBytes,
      Math.min(this.#source.blob.size, observed),
    );
  }
}

function normalizeSource(source: UploadSource): NormalizedSource {
  if (isBlob(source) && hasFileName(source)) {
    validateSource(source, source.name);
    return { source, blob: source, name: source.name };
  }
  if (
    typeof source === "object" &&
    source !== null &&
    "blob" in source &&
    "name" in source &&
    isBlob(source.blob) &&
    typeof source.name === "string"
  ) {
    validateSource(source.blob, source.name);
    return { source, blob: source.blob, name: source.name };
  }
  throw new FilepackClientError("INVALID_UPLOAD_SOURCE");
}

function validateSource(blob: Blob, name: string): void {
  if (name.length === 0 || blob.type.length === 0) {
    throw new FilepackClientError("INVALID_UPLOAD_SOURCE");
  }
}

function isBlob(value: unknown): value is Blob {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Blob).size === "number" &&
    typeof (value as Blob).type === "string" &&
    typeof (value as Blob).slice === "function"
  );
}

function hasFileName(value: Blob): value is File {
  return "name" in value && typeof value.name === "string";
}

function normalizeBasePath(value: string | undefined): string {
  const basePath = value ?? DEFAULT_BASE_PATH;
  if (
    typeof basePath !== "string" ||
    !basePath.startsWith("/") ||
    basePath.startsWith("//") ||
    basePath.includes("\\") ||
    basePath.includes("?") ||
    basePath.includes("#") ||
    hasUnsafePathCharacter(basePath) ||
    /%(?:2f|5c)/iu.test(basePath)
  ) {
    throw new FilepackClientError("INVALID_CLIENT_CONFIGURATION");
  }
  const normalized = `/${basePath.split("/").filter(Boolean).join("/")}`;
  if (normalized === "/") {
    throw new FilepackClientError("INVALID_CLIENT_CONFIGURATION");
  }
  return normalized;
}

function hasUnsafePathCharacter(value: string): boolean {
  return Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 32 || code === 127;
  });
}

function concurrency(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved <= 0 ||
    resolved > MAX_CONCURRENCY
  ) {
    throw new FilepackClientError("INVALID_CLIENT_CONFIGURATION");
  }
  return resolved;
}

function defaultXhrFactory(): XMLHttpRequest {
  if (typeof XMLHttpRequest !== "function") {
    throw new FilepackClientError("INVALID_CLIENT_CONFIGURATION");
  }
  return new XMLHttpRequest();
}

function toClientError(value: unknown): FilepackClientError {
  return value instanceof FilepackClientError
    ? value
    : new FilepackClientError("CLIENT_PROTOCOL_ERROR", { cause: value });
}

async function mapConcurrent<TInput, TOutput>(
  values: readonly TInput[],
  limit: number,
  operation: (value: TInput, index: number) => Promise<TOutput>,
): Promise<readonly TOutput[]> {
  const output: TOutput[] = new Array(values.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(limit, values.length) },
    async () => {
      while (nextIndex < values.length) {
        const index = nextIndex;
        nextIndex += 1;
        const value = values[index];
        if (value !== undefined) {
          output[index] = await operation(value, index);
        }
      }
    },
  );
  await Promise.all(workers);
  return output;
}
