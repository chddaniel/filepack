import type { JsonValue } from "./domain.js";
import { FilepackError } from "./errors.js";

const MAX_JSON_DEPTH = 64;
const MAX_JSON_NODES = 10_000;
const MAX_JSON_BYTES = 1024 * 1024;

type AssignValue = (value: JsonValue) => void;

type TraversalTask =
  | {
      readonly kind: "visit";
      readonly value: unknown;
      readonly depth: number;
      readonly assign: AssignValue;
    }
  | { readonly kind: "exit"; readonly value: object };

/** Validates and safely copies a bounded recursively JSON-compatible value. */
export function parseJsonValue(value: unknown): JsonValue {
  let result: JsonValue | undefined;
  const active = new WeakSet<object>();
  const tasks: TraversalTask[] = [
    {
      kind: "visit",
      value,
      depth: 0,
      assign(parsed) {
        result = parsed;
      },
    },
  ];
  let scheduledNodeCount = 1;
  let encodedByteCount = 0;

  while (tasks.length > 0) {
    const task = tasks.pop();
    if (task === undefined) {
      break;
    }
    if (task.kind === "exit") {
      active.delete(task.value);
      continue;
    }

    if (task.depth > MAX_JSON_DEPTH) {
      throw invalidMetadata();
    }

    const primitive = parsePrimitive(task.value);
    if (primitive.valid) {
      encodedByteCount += encodedJsonBytes(primitive.value);
      assertByteBudget(encodedByteCount);
      task.assign(primitive.value);
      continue;
    }
    if (!isObject(task.value)) {
      throw invalidMetadata();
    }

    const source = task.value;
    if (active.has(source)) {
      throw invalidMetadata();
    }
    active.add(source);
    tasks.push({ kind: "exit", value: source });

    if (Array.isArray(source)) {
      let length: number;
      try {
        length = source.length;
      } catch (cause) {
        throw invalidMetadata(cause);
      }
      scheduledNodeCount = reserveNodes(scheduledNodeCount, length);
      encodedByteCount += 2 + Math.max(0, length - 1);
      assertByteBudget(encodedByteCount);
      const output: JsonValue[] = new Array<JsonValue>(length);
      task.assign(output);
      pushArrayTasks(source, output, task.depth, tasks);
      continue;
    }

    assertPlainObject(source);
    const output: Record<string, JsonValue> = {};
    task.assign(output);
    const objectStats = pushObjectTasks(
      source,
      output,
      task.depth,
      tasks,
      MAX_JSON_NODES - scheduledNodeCount,
      MAX_JSON_BYTES - encodedByteCount,
    );
    scheduledNodeCount += objectStats.nodeCount;
    encodedByteCount += objectStats.encodedBytes;
    assertByteBudget(encodedByteCount);
  }

  if (result === undefined) {
    throw invalidMetadata();
  }
  return result;
}

function parsePrimitive(
  value: unknown,
):
  | { readonly valid: true; readonly value: string | number | boolean | null }
  | { readonly valid: false } {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return { valid: true, value };
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return { valid: true, value };
  }
  return { valid: false };
}

function pushArrayTasks(
  source: readonly unknown[],
  output: JsonValue[],
  depth: number,
  tasks: TraversalTask[],
): void {
  let keys: readonly PropertyKey[];
  try {
    keys = Reflect.ownKeys(source);
  } catch (cause) {
    throw invalidMetadata(cause);
  }

  if (
    keys.some(
      (key) =>
        typeof key !== "string" ||
        (key !== "length" && !isArrayIndex(key, output.length)),
    )
  ) {
    throw invalidMetadata();
  }

  for (let index = output.length - 1; index >= 0; index -= 1) {
    let hasIndex: boolean;
    try {
      hasIndex = Object.hasOwn(source, index);
    } catch (cause) {
      throw invalidMetadata(cause);
    }
    if (!hasIndex) {
      throw invalidMetadata();
    }
    const descriptor = getDataDescriptor(source, String(index), false);
    tasks.push({
      kind: "visit",
      value: descriptor.value,
      depth: depth + 1,
      assign(parsed) {
        output[index] = parsed;
      },
    });
  }
}

function pushObjectTasks(
  source: object,
  output: Record<string, JsonValue>,
  depth: number,
  tasks: TraversalTask[],
  remainingNodes: number,
  remainingBytes: number,
): { readonly nodeCount: number; readonly encodedBytes: number } {
  let keys: readonly PropertyKey[];
  try {
    keys = Reflect.ownKeys(source);
  } catch (cause) {
    throw invalidMetadata(cause);
  }
  if (keys.some((key) => typeof key !== "string")) {
    throw invalidMetadata();
  }
  if (keys.length > remainingNodes) {
    throw invalidMetadata();
  }

  let encodedBytes = 2 + Math.max(0, keys.length - 1) + keys.length;
  if (encodedBytes > remainingBytes) {
    throw invalidMetadata();
  }

  for (let index = keys.length - 1; index >= 0; index -= 1) {
    const key = keys[index];
    if (typeof key !== "string") {
      throw invalidMetadata();
    }
    encodedBytes += encodedJsonBytes(key);
    if (encodedBytes > remainingBytes) {
      throw invalidMetadata();
    }
    const descriptor = getDataDescriptor(source, key, true);
    tasks.push({
      kind: "visit",
      value: descriptor.value,
      depth: depth + 1,
      assign(parsed) {
        Object.defineProperty(output, key, {
          value: parsed,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      },
    });
  }
  return { nodeCount: keys.length, encodedBytes };
}

function getDataDescriptor(
  source: object,
  key: string,
  requireEnumerable: boolean,
): PropertyDescriptor & { readonly value: unknown } {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(source, key);
  } catch (cause) {
    throw invalidMetadata(cause);
  }
  if (
    descriptor === undefined ||
    !("value" in descriptor) ||
    (requireEnumerable && descriptor.enumerable !== true)
  ) {
    throw invalidMetadata();
  }
  return {
    ...descriptor,
    value: (descriptor as { readonly value: unknown }).value,
  };
}

function assertPlainObject(value: object): void {
  let prototype: unknown;
  try {
    prototype = Object.getPrototypeOf(value);
  } catch (cause) {
    throw invalidMetadata(cause);
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalidMetadata();
  }
}

function encodedJsonBytes(value: string | number | boolean | null): number {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) {
      throw invalidMetadata();
    }
    return new TextEncoder().encode(encoded).byteLength;
  } catch (cause) {
    if (cause instanceof FilepackError) {
      throw cause;
    }
    throw invalidMetadata(cause);
  }
}

function reserveNodes(current: number, additional: number): number {
  if (additional > MAX_JSON_NODES - current) {
    throw invalidMetadata();
  }
  return current + additional;
}

function assertByteBudget(encodedBytes: number): void {
  if (encodedBytes > MAX_JSON_BYTES) {
    throw invalidMetadata();
  }
}

function isArrayIndex(key: string, length: number): boolean {
  if (!/^(?:0|[1-9][0-9]*)$/.test(key)) {
    return false;
  }
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function invalidMetadata(cause?: unknown): FilepackError {
  return new FilepackError("INVALID_ROUTE_METADATA", { cause });
}
