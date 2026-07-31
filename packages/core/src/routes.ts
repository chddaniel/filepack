import type { StandardSchemaV1 } from "@standard-schema/spec";
import type {
  FilepackActor,
  JsonValue,
  UploadFileDescriptor,
} from "./domain.js";
import { FilepackError } from "./errors.js";
import { parseJsonValue } from "./json.js";

/** Standard Schema v1 input accepted by an upload route. */
export type FilepackSchema = StandardSchemaV1<unknown, unknown>;

declare const routeSchema: unique symbol;

/** Validated upload route with schema-aware authorization input. */
export interface UploadRoute<
  TSchema extends FilepackSchema | undefined = undefined,
> {
  readonly [routeSchema]: TSchema;
  /** Optional server-only Standard Schema validator for route input. */
  readonly input?: TSchema;
  /** Allowed exact MIME types or wildcard patterns. */
  readonly accepts: readonly [string, ...string[]];
  /** Maximum declared size of each file in bytes. */
  readonly maxFileSize: number;
  /** Maximum files accepted by one plan request. */
  readonly maxFileCount: number;
  /** Optional route-specific authorization run before IDs or records exist. */
  readonly authorizeUpload?: (context: {
    /** Authenticated host actor requesting the plan. */
    readonly actor: FilepackActor;
    /** Parsed schema output, or `null` for a schema-free route. */
    readonly input: TSchema extends FilepackSchema
      ? StandardSchemaV1.InferOutput<TSchema>
      : null;
    /** Validated file descriptors requested by the actor. */
    readonly files: readonly UploadFileDescriptor[];
  }) => boolean | Promise<boolean>;
}

/** Type-erased upload route used to constrain router values safely. */
export interface AnyUploadRoute {
  readonly [routeSchema]: FilepackSchema | undefined;
}

/** Named collection of Filepack upload routes. */
export type FilepackRouter = Readonly<Record<string, AnyUploadRoute>>;

type UploadRouteDefinition<TSchema extends FilepackSchema | undefined> = Omit<
  UploadRoute<TSchema>,
  typeof routeSchema
>;

/** Defines a schema-backed upload route while preserving input inference. */
export function route<const TSchema extends FilepackSchema>(
  definition: UploadRouteDefinition<TSchema> & { readonly input: TSchema },
): UploadRoute<TSchema>;
/** Defines an upload route that accepts no route input. */
export function route(
  definition: UploadRouteDefinition<undefined> & {
    readonly input?: undefined;
  },
): UploadRoute<undefined>;
export function route(definition: unknown): AnyUploadRoute {
  return definition as AnyUploadRoute;
}

/** Infers the caller input required by an upload route. */
export type RouteInput<TRoute> =
  TRoute extends UploadRoute<infer TSchema>
    ? TSchema extends FilepackSchema
      ? StandardSchemaV1.InferInput<TSchema>
      : undefined
    : never;

/** Runtime route projection used by server validation and authorization. */
export interface RuntimeUploadRoute {
  /** Optional server-only Standard Schema validator. */
  readonly input?: FilepackSchema;
  /** Allowed exact MIME types or wildcard patterns. */
  readonly accepts: readonly [string, ...string[]];
  /** Maximum declared size of each file in bytes. */
  readonly maxFileSize: number;
  /** Maximum files accepted by one plan request. */
  readonly maxFileCount: number;
  /** Type-erased route authorization used by core at runtime. */
  readonly authorizeUpload?: (context: {
    /** Authenticated host actor requesting the plan. */
    readonly actor: FilepackActor;
    /** Parsed schema output. */
    readonly input: unknown;
    /** Validated file descriptors requested by the actor. */
    readonly files: readonly UploadFileDescriptor[];
  }) => boolean | Promise<boolean>;
}

const mimeToken = /^[!#$%&'+.^_`|~0-9A-Za-z-]+$/;

/** Resolves a configured route or throws a stable unknown-route error. */
export function getRuntimeRoute(
  router: FilepackRouter,
  routeName: string,
): RuntimeUploadRoute {
  let candidate: unknown;
  try {
    if (!Object.hasOwn(router, routeName)) {
      throw new FilepackError("UNKNOWN_ROUTE");
    }
    candidate = router[routeName];
  } catch (cause) {
    if (cause instanceof FilepackError) {
      throw cause;
    }
    throw new FilepackError("INVALID_CONFIGURATION", { cause });
  }
  if (!isPlainObject(candidate)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }
  return candidate as unknown as RuntimeUploadRoute;
}

/** Validates all route configuration owned by a Filepack instance. */
export function validateRouter(router: FilepackRouter): void {
  if (!isObjectRecord(router) || Array.isArray(router)) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }

  let names: string[];
  try {
    names = Object.keys(router);
  } catch (cause) {
    throw new FilepackError("INVALID_CONFIGURATION", { cause });
  }
  if (names.length === 0) {
    throw new FilepackError("INVALID_CONFIGURATION");
  }

  for (const name of names) {
    if (name.length === 0) {
      throw new FilepackError("INVALID_CONFIGURATION");
    }

    const routeDefinition = getRuntimeRoute(router, name);
    let valid: boolean;
    try {
      valid =
        Array.isArray(routeDefinition.accepts) &&
        routeDefinition.accepts.length > 0 &&
        isDenseArray(routeDefinition.accepts) &&
        routeDefinition.accepts.every(isMimePattern) &&
        isPositiveSafeInteger(routeDefinition.maxFileSize) &&
        isPositiveSafeInteger(routeDefinition.maxFileCount) &&
        (routeDefinition.authorizeUpload === undefined ||
          typeof routeDefinition.authorizeUpload === "function") &&
        (routeDefinition.input === undefined ||
          isStandardSchema(routeDefinition.input));
    } catch (cause) {
      throw new FilepackError("INVALID_CONFIGURATION", { cause });
    }
    if (!valid) {
      throw new FilepackError("INVALID_CONFIGURATION");
    }
  }
}

/**
 * Validates declared file count, size, and MIME type against a route and
 * returns a safe projection with a canonical lowercase MIME type.
 */
export function validateFileDescriptors(
  routeDefinition: RuntimeUploadRoute,
  files: readonly UploadFileDescriptor[],
): readonly UploadFileDescriptor[] {
  if (!Array.isArray(files) || !isDenseArray(files)) {
    throw new FilepackError("INVALID_FILE_DESCRIPTOR");
  }
  let fileCount: number;
  try {
    fileCount = files.length;
  } catch (cause) {
    throw new FilepackError("INVALID_FILE_DESCRIPTOR", { cause });
  }
  if (fileCount === 0) {
    throw new FilepackError("INVALID_FILE_DESCRIPTOR");
  }
  if (fileCount > routeDefinition.maxFileCount) {
    throw new FilepackError("TOO_MANY_FILES");
  }

  const validated: UploadFileDescriptor[] = [];
  for (let index = 0; index < fileCount; index += 1) {
    let candidate: unknown;
    try {
      candidate = files[index];
    } catch (cause) {
      throw new FilepackError("INVALID_FILE_DESCRIPTOR", { cause });
    }
    if (!isPlainObject(candidate)) {
      throw new FilepackError("INVALID_FILE_DESCRIPTOR");
    }

    let name: unknown;
    let type: unknown;
    let size: unknown;
    try {
      name = candidate.name;
      type = candidate.type;
      size = candidate.size;
    } catch (cause) {
      throw new FilepackError("INVALID_FILE_DESCRIPTOR", { cause });
    }
    if (
      typeof name !== "string" ||
      name.length === 0 ||
      !isConcreteMimeType(type) ||
      !Number.isSafeInteger(size) ||
      typeof size !== "number" ||
      size < 0
    ) {
      throw new FilepackError("INVALID_FILE_DESCRIPTOR");
    }

    const canonicalType = type.toLowerCase();
    if (size > routeDefinition.maxFileSize) {
      throw new FilepackError("FILE_TOO_LARGE");
    }
    if (
      !routeDefinition.accepts.some((pattern) =>
        mimeMatches(pattern, canonicalType),
      )
    ) {
      throw new FilepackError("FILE_TYPE_NOT_ALLOWED");
    }
    validated.push({ name, type: canonicalType, size });
  }
  return validated;
}

/** Parses route input and converts validated output to persisted JSON metadata. */
export async function parseRouteInput(
  routeDefinition: RuntimeUploadRoute,
  rawInput: unknown,
): Promise<{ readonly input: unknown; readonly metadata: JsonValue }> {
  if (routeDefinition.input === undefined) {
    if (rawInput !== undefined) {
      throw new FilepackError("INVALID_ROUTE_INPUT");
    }
    return { input: null, metadata: null };
  }

  let result: Awaited<ReturnType<FilepackSchema["~standard"]["validate"]>>;
  try {
    result = await routeDefinition.input["~standard"].validate(rawInput);
  } catch (cause) {
    throw new FilepackError("INVALID_ROUTE_INPUT", { cause });
  }

  if (result.issues !== undefined) {
    throw new FilepackError("INVALID_ROUTE_INPUT", { cause: result.issues });
  }

  return {
    input: result.value,
    metadata: parseJsonValue(result.value),
  };
}

function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value > 0;
}

function isObjectRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === "object" && value !== null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isObjectRecord(value) || Array.isArray(value)) {
    return false;
  }
  try {
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

function isDenseArray(value: readonly unknown[]): boolean {
  try {
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

function isStandardSchema(value: unknown): value is FilepackSchema {
  if (!isObjectRecord(value)) {
    return false;
  }
  try {
    const standard: unknown = value["~standard"];
    return (
      isObjectRecord(standard) &&
      standard.version === 1 &&
      typeof standard.validate === "function"
    );
  } catch {
    return false;
  }
}

function isMimePattern(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const parts = value.split("/");
  if (parts.length !== 2) {
    return false;
  }
  const [type, subtype] = parts;
  if (type === "*" || subtype === "*") {
    return (
      (type === "*" && subtype === "*") ||
      (type !== undefined && mimeToken.test(type) && subtype === "*")
    );
  }
  return (
    type !== undefined &&
    subtype !== undefined &&
    mimeToken.test(type) &&
    mimeToken.test(subtype)
  );
}

function isConcreteMimeType(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const parts = value.split("/");
  return (
    parts.length === 2 &&
    parts[0] !== undefined &&
    parts[1] !== undefined &&
    mimeToken.test(parts[0]) &&
    mimeToken.test(parts[1])
  );
}

function mimeMatches(pattern: string, contentType: string): boolean {
  const normalizedPattern = pattern.toLowerCase();
  const normalizedType = contentType.toLowerCase();
  if (normalizedPattern === "*/*" || normalizedPattern === normalizedType) {
    return true;
  }
  const slash = normalizedPattern.indexOf("/");
  return (
    normalizedPattern.endsWith("/*") &&
    normalizedType.startsWith(`${normalizedPattern.slice(0, slash)}/`)
  );
}
