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
- Resume for large uploads at completed-part boundaries
- A headless client that works without a frontend framework

Public delivery, replacement, ownership transfer, folders, search, scans,
transformations, arbitrary byte-offset resume, cross-device resume, and
prebuilt UI are outside the first release. They need separate product decisions
later.

## Why it is different

Filepack does not require a hosted Filepack account or force one framework or
storage provider. The application owns its files and remains in control.

## Chatpack

Chatpack will own its optional `chatpack/file` integration. The retained design
stores stable Filepack attachment IDs and keeps upload, ownership, and download
access in Filepack. The projects do not share core code.

## Goal

Adding uploads should feel like installing a package, defining a route, and
connecting storage—not building another upload system.
