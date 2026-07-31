# ADR 0034 — M5B uses one headless resumable browser client

- Status: accepted
- Date: 2026-07-30
- Decision register: D-034
- Implements: D-002, D-010, D-011, D-015, D-016, and D-031

## Context

The server protocol supports single PUT and durable multipart attempts. Browser
applications still need one typed API for planning, XHR progress, safe retry,
pause, cancellation, bounded concurrency, and reload recovery. Progress sent
over a network is not the same as progress durably recorded by the server.

## Decision

Publish `@filepack/client` with `createFilepackClient<TRouter>()`. Router usage
is type-only. Built JavaScript has no runtime import of `@filepack/core`.

`upload()` accepts `File` values or named Blobs and returns an `UploadTask`.
The task exposes `pause()`, `resume()`, `cancel()`, and an ordered `result`
promise. `resumeUpload()` accepts an attempt ID plus the original file again.
Only active multipart attempts support reload recovery.

Control requests use `fetch`. Target PUTs use `XMLHttpRequest`. Control headers
never enter target requests. The handler base path is a strict same-origin path.
File concurrency is bounded per task. Part concurrency is one task-global bound
across all multipart files in that task.
Safe idempotent operations and ambiguous transfers use fixed bounded retries.
Planning is not retried because it is not idempotent.

Progress reports both `transferredBytes` and `confirmedBytes`. Transferred bytes
are browser-observed and clamped to file size. Confirmed bytes advance only for
durable multipart receipts or final completion. Callback failures do not alter
the upload lifecycle.

Pause aborts active XHR work but keeps the server attempt active. Resume reads
durable state where needed and continues missing work. Cancel stops active XHR,
ordinary control requests, and retry delays. It separately calls server abort
for known attempts. The `aborted` result is reserved for server-confirmed abort.
Failed confirmation returns retryable
`UPLOAD_ABORT_UNCONFIRMED` with the attempt ID.

## Consequences

- Local handler targets and direct S3-compatible targets use the same client
  call.
- Multipart recovery resumes at recorded part boundaries after the caller
  supplies the original bytes again.
- S3/R2 CORS must expose `ETag` for multipart part responses.
- Size and MIME checks reject an obvious wrong recovery file. Full content
  identity is not cryptographically proven.
- React, UI, framework bindings, tus, byte-offset resume, browser byte
  persistence, service workers, cross-device resume, and single-PUT reload
  recovery remain outside M5B.

## Alternatives rejected

- Fetch upload bodies: portable upload progress remains insufficient.
- React-first client: couples upload lifecycle to one UI framework.
- Retrying plan creation: an ambiguous response can create unknown orphan
  attempts.
- Calling a local stop `aborted`: hides unconfirmed server authority.
