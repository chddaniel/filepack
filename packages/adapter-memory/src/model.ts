import type {
  ActiveUploadAttempt,
  IsoTimestamp,
  ObjectCleanupClaim,
  ObjectKey,
  TerminalAttemptStatus,
} from "@filepack/core";

export interface StoredAttempt {
  attempt: ActiveUploadAttempt;
  status: "active" | "completed" | TerminalAttemptStatus;
}

export interface CleanupJob {
  readonly objectKey: ObjectKey;
  readonly reason: ObjectCleanupClaim["reason"];
  readonly deleteAfter: IsoTimestamp;
  readonly multipartSessionId?: string;
  claimId?: string;
  leaseExpiresAt?: IsoTimestamp;
  sealedAt?: IsoTimestamp;
}
