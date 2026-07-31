/**
 * `@filepack/adapter-memory` — in-memory FileRecordStore adapter.
 *
 * This zero-setup adapter is the reference implementation for authors building
 * a Filepack persistence adapter. Data is lost when the process exits.
 *
 * @module
 */

export { memoryAdapter } from "./store.js";
