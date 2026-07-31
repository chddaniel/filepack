import { FilepackClientError } from "./types.js";

/** Internal reason why a task stopped one active XHR. */
export type TransferInterruption = "paused" | "cancelled";

/** Task-owned XHR registration and interruption boundary. */
export interface XhrControl {
  register(xhr: XMLHttpRequest): void;
  unregister(xhr: XMLHttpRequest): void;
  interruptionFor(xhr: XMLHttpRequest): TransferInterruption | null;
}

/** Internal interruption used to return control to the task state machine. */
export class TransferInterruptedError extends Error {
  readonly reason: TransferInterruption;

  constructor(reason: TransferInterruption) {
    super(`Upload transfer ${reason}.`);
    this.name = "TransferInterruptedError";
    this.reason = reason;
  }
}

/** Successful XHR upload response required by single and multipart callers. */
export interface XhrUploadResult {
  readonly etag: string | null;
}

/** Internal transfer failure retaining only browser-visible HTTP status. */
export class XhrHttpError extends FilepackClientError {
  readonly status: number;

  constructor(status: number) {
    super("UPLOAD_TRANSFER_FAILED", { retryable: status >= 500 });
    this.status = status;
  }
}

/** Sends one Blob through XHR without adding control-request headers. */
export function uploadBlobWithXhr(input: {
  readonly xhrFactory: () => XMLHttpRequest;
  readonly control: XhrControl;
  readonly url: string;
  readonly method: "PUT";
  readonly headers: Readonly<Record<string, string>>;
  readonly blob: Blob;
  readonly onProgress: (loaded: number) => void;
}): Promise<XhrUploadResult> {
  const xhr = input.xhrFactory();
  input.control.register(xhr);

  return new Promise((resolve, reject) => {
    let settled = false;

    const finish = (
      result:
        | { readonly state: "resolved"; readonly value: XhrUploadResult }
        | { readonly state: "rejected"; readonly cause: unknown },
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      input.control.unregister(xhr);
      if (result.state === "resolved") {
        resolve(result.value);
      } else {
        reject(result.cause);
      }
    };

    xhr.upload.addEventListener("progress", (event) => {
      if (!settled && event.lengthComputable) {
        input.onProgress(Math.min(event.loaded, input.blob.size));
      }
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        finish({
          state: "resolved",
          value: { etag: xhr.getResponseHeader("etag") },
        });
        return;
      }
      finish({
        state: "rejected",
        cause: new XhrHttpError(xhr.status),
      });
    });
    xhr.addEventListener("error", () => {
      finish({
        state: "rejected",
        cause: new FilepackClientError("UPLOAD_TRANSFER_FAILED", {
          retryable: true,
        }),
      });
    });
    xhr.addEventListener("timeout", () => {
      finish({
        state: "rejected",
        cause: new FilepackClientError("UPLOAD_TRANSFER_FAILED", {
          retryable: true,
        }),
      });
    });
    xhr.addEventListener("abort", () => {
      const reason = input.control.interruptionFor(xhr);
      finish({
        state: "rejected",
        cause:
          reason === null
            ? new FilepackClientError("UPLOAD_TRANSFER_FAILED", {
                retryable: true,
              })
            : new TransferInterruptedError(reason),
      });
    });

    try {
      xhr.open(input.method, input.url);
      for (const [name, value] of Object.entries(input.headers)) {
        xhr.setRequestHeader(name, value);
      }
      xhr.send(input.blob);
    } catch (cause) {
      finish({
        state: "rejected",
        cause: new FilepackClientError("UPLOAD_TRANSFER_FAILED", {
          retryable: true,
          cause,
        }),
      });
    }
  });
}
