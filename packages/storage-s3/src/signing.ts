import { S3Client } from "@aws-sdk/client-s3";

import { FilepackError, type IsoTimestamp } from "@filepack/core";

const MAX_SIGNED_URL_TTL_SECONDS = 604_800;

export const SIGNABLE_UPLOAD_HEADERS = new Set([
  "content-type",
  "if-none-match",
]);

export function signedUrlTtl(expiresAt: IsoTimestamp): number {
  const milliseconds = Date.parse(expiresAt);
  const expiresIn = Math.ceil((milliseconds - Date.now()) / 1_000);
  if (
    !Number.isFinite(milliseconds) ||
    expiresIn < 1 ||
    expiresIn > MAX_SIGNED_URL_TTL_SECONDS
  ) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  return expiresIn;
}

export function createSigningClient(client: S3Client): S3Client {
  // `config` is SDK public resolved configuration. These two resolved
  // providers cannot be passed back as client input and do not affect offline
  // presigning; every other host option is retained.
  const { retryStrategy, serviceConfiguredEndpoint, ...config } = client.config;
  void retryStrategy;
  void serviceConfiguredEndpoint;
  return new S3Client({
    ...config,
    requestChecksumCalculation: "WHEN_REQUIRED",
  });
}
