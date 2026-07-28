import type {
  FileAction,
  FilepackActor,
  ReadyFileRecord,
  UploadFileDescriptor,
} from "./domain.js";
import { FilepackError, isFilepackError } from "./errors.js";
import type { RuntimeUploadRoute } from "./routes.js";

/** Global authorization hook for protected ready-file operations. */
export type AuthorizeFile = (context: {
  /** Authenticated host actor requesting access. */
  readonly actor: FilepackActor;
  /** Ready server record being protected. */
  readonly file: ReadyFileRecord;
  /** Metadata, download, or deletion action being requested. */
  readonly action: FileAction;
}) => boolean | Promise<boolean>;

/** Validates that trusted host authentication produced a usable actor. */
export function validateActor(actor: FilepackActor): void {
  if (
    typeof actor !== "object" ||
    actor === null ||
    typeof actor.id !== "string" ||
    actor.id.length === 0
  ) {
    throw new FilepackError("INVALID_ACTOR");
  }
}

/** Runs a route's upload authorization hook with validated server input. */
export async function authorizeUpload(
  routeDefinition: RuntimeUploadRoute,
  actor: FilepackActor,
  input: unknown,
  files: readonly UploadFileDescriptor[],
): Promise<void> {
  if (routeDefinition.authorizeUpload === undefined) {
    return;
  }

  const allowed = await runAuthorization(() =>
    routeDefinition.authorizeUpload?.({ actor, input, files }),
  );
  if (!allowed) {
    throw new FilepackError("FORBIDDEN");
  }
}

/** Enforces the global hook or the default owner-only file policy. */
export async function authorizeFileAccess(
  authorize: AuthorizeFile | undefined,
  actor: FilepackActor,
  file: ReadyFileRecord,
  action: FileAction,
): Promise<void> {
  if (authorize === undefined) {
    if (file.ownerId !== actor.id) {
      throw new FilepackError("FORBIDDEN");
    }
    return;
  }

  const allowed = await runAuthorization(() =>
    authorize({ actor, file, action }),
  );
  if (!allowed) {
    throw new FilepackError("FORBIDDEN");
  }
}

async function runAuthorization(
  authorize: () => boolean | undefined | Promise<boolean | undefined>,
): Promise<boolean> {
  try {
    return (await authorize()) === true;
  } catch (cause) {
    if (isFilepackError(cause)) {
      throw cause;
    }
    throw new FilepackError("INTERNAL_ERROR", { cause });
  }
}
