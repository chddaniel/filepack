import { FilepackError } from "./errors.js";

/** Explicit download delivery mode. */
export type DownloadDelivery = "attachment" | "inline";

/** One inclusive HTTP byte range request. */
export type DownloadRange =
  | { readonly kind: "from"; readonly start: number; readonly end?: number }
  | { readonly kind: "suffix"; readonly length: number };

/** Inclusive byte range returned for a partial response. */
export interface DownloadContentRange {
  readonly start: number;
  readonly end: number;
  readonly total: number;
}

/** Safe media types allowed for inline delivery by default. */
export const DEFAULT_INLINE_CONTENT_TYPES = [
  "audio/mp4",
  "audio/mpeg",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
  "video/mp4",
  "video/ogg",
  "video/webm",
] as const;

const MIME_TYPE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const SAFE_INLINE_CONTENT_TYPES = new Set<string>(DEFAULT_INLINE_CONTENT_TYPES);

/** Validates and normalizes a host inline MIME allowlist. */
export function normalizeInlineContentTypes(
  value: readonly string[] | undefined,
): readonly string[] {
  const configured = value ?? DEFAULT_INLINE_CONTENT_TYPES;
  if (!Array.isArray(configured)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  const normalized = new Set<string>();
  for (const contentType of configured) {
    if (
      typeof contentType !== "string" ||
      !MIME_TYPE.test(contentType) ||
      !SAFE_INLINE_CONTENT_TYPES.has(contentType.toLowerCase())
    ) {
      throw new FilepackError("INVALID_CONFIGURATION");
    }
    normalized.add(contentType.toLowerCase());
  }
  return [...normalized];
}

/** Resolves requested delivery without widening inline delivery implicitly. */
export function resolveDownloadDelivery(
  requested: DownloadDelivery | undefined,
  contentType: string,
  inlineContentTypes: readonly string[],
): DownloadDelivery {
  const delivery = requested ?? "attachment";
  if (delivery !== "attachment" && delivery !== "inline") {
    throw new FilepackError("INVALID_REQUEST");
  }
  if (delivery === "inline" && !inlineContentTypes.includes(contentType)) {
    throw new FilepackError("FILE_TYPE_NOT_ALLOWED");
  }
  return delivery;
}
