"use client";

import { useRef, useState, type ChangeEvent, type FormEvent } from "react";

import {
  createFilepackClient,
  type UploadProgressEvent,
  type UploadTask,
} from "@filepack/client";

import type { PlaygroundFilepackRouter } from "./filepack.server";
import styles from "./page.module.css";

const client = createFilepackClient<PlaygroundFilepackRouter>({
  controlFetch: (input, init) => globalThis.fetch(input, init),
  maxConcurrentFiles: 1,
  maxConcurrentParts: 1,
});

interface ProgressState {
  readonly confirmedBytes: number;
  readonly percentage: number;
  readonly phase: UploadProgressEvent["phase"];
  readonly totalBytes: number;
  readonly transferredBytes: number;
}

const initialProgress: ProgressState = {
  confirmedBytes: 0,
  percentage: 0,
  phase: "planning",
  totalBytes: 0,
  transferredBytes: 0,
};

export function Uploader() {
  const task = useRef<UploadTask | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState(initialProgress);
  const [running, setRunning] = useState(false);
  const [fileId, setFileId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  function selectFile(event: ChangeEvent<HTMLInputElement>) {
    setFile(event.target.files?.[0] ?? null);
    setFileId(null);
    setError(null);
    setProgress(initialProgress);
  }

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (file === null || running) {
      return;
    }

    setRunning(true);
    setFileId(null);
    setError(null);
    const uploadTask = client.upload({
      route: "documents",
      files: [file],
      onProgress: updateProgress,
    });
    task.current = uploadTask;

    try {
      const [result] = await uploadTask.result;
      if (result?.status === "completed") {
        setFileId(result.file.id);
      } else if (result?.status === "aborted") {
        setError("Upload cancelled.");
      } else {
        setError(result?.error.message ?? "Upload failed safely.");
      }
    } catch {
      setError("Upload failed safely.");
    } finally {
      task.current = null;
      setRunning(false);
    }
  }

  function updateProgress(event: UploadProgressEvent) {
    setProgress({
      confirmedBytes: event.confirmedBytes,
      percentage: event.percentage,
      phase: event.phase,
      totalBytes: event.totalBytes,
      transferredBytes: event.transferredBytes,
    });
  }

  return (
    <form className={styles.uploader} onSubmit={upload}>
      <h2>Upload one private file</h2>
      <label className={styles.picker}>
        Choose a file up to 25 MiB
        <input type="file" onChange={selectFile} />
      </label>

      <div className={styles.actions}>
        <button type="submit" disabled={file === null || running}>
          Upload
        </button>
        <button
          type="button"
          disabled={!running}
          onClick={() => task.current?.pause()}
        >
          Pause
        </button>
        <button
          type="button"
          disabled={!running}
          onClick={() => task.current?.resume()}
        >
          Resume
        </button>
        <button
          type="button"
          disabled={!running}
          onClick={() => task.current?.cancel()}
        >
          Cancel
        </button>
      </div>

      <div className={styles.progress} aria-live="polite">
        <span>{progress.phase}</span>
        <span>{progress.percentage.toFixed(0)}%</span>
        <progress max={100} value={progress.percentage} />
        <span className={styles.details}>
          {progress.transferredBytes} transferred · {progress.confirmedBytes}{" "}
          confirmed · {progress.totalBytes} total
        </span>
      </div>

      {fileId === null ? null : (
        <p className={styles.result} data-testid="stable-file-id">
          Stable file ID: <strong>{fileId}</strong>
        </p>
      )}
      {error === null ? null : (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
