# Filepack — Summary

> Non-technical overview. Technical detail lives in `docs/MVP.md` and
> `docs/ARCHITECTURE.md`.

## What Filepack is

Filepack helps developers add file uploads without rebuilding upload rules,
security, progress, storage integration, and file lifecycle every time.

Developers keep their existing authentication, database, and storage. Filepack
connects those pieces through one small API.

## First release

The first release supports:

- Images, videos, PDFs, and other route-approved files
- Direct production uploads to AWS S3 or Cloudflare R2, plus local development
  storage
- File type, size, count, and permission rules
- Progress, cancellation, retry, and clear errors
- Stable file records, owner-scoped file lists, protected downloads, and safe
  deletion
- A headless client that works without a frontend framework
- A simple Chatpack attachment bridge

Public delivery, replacement, ownership transfer, folders, search, scans,
transformations, multipart uploads, resumability, and prebuilt UI are outside
the first release. They need separate product decisions later.

## Why it is different

Filepack does not require a hosted Filepack account or force one framework or
storage provider. The application owns its files and remains in control.

## Chatpack

Chatpack messages store stable Filepack attachment IDs. Filepack handles upload,
ownership, and download access separately, so both projects can evolve without
sharing internal code.

## Goal

Adding uploads should feel like installing a package, defining a route, and
connecting storage—not building another upload system.
