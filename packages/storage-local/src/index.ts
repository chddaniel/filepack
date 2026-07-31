/**
 * `@filepack/storage-local` — development-only local disk ObjectStorage.
 *
 * Stored objects survive process restarts. Temporary upload and download
 * capabilities do not, so this adapter is intended for one development
 * process only.
 *
 * @module
 */

export { localAdapter, type LocalAdapterOptions } from "./storage.js";
