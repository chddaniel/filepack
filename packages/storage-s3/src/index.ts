/**
 * `@filepack/storage-s3` — direct S3-compatible ObjectStorage for AWS S3 and
 * Cloudflare R2.
 *
 * @module
 */

export {
  r2Adapter,
  s3Adapter,
  type R2AdapterOptions,
  type R2Credentials,
  type S3AdapterOptions,
} from "./storage.js";
