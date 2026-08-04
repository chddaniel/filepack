import type { StandardSchemaV1 } from "@standard-schema/spec";
import { describe, expect, it } from "vitest";
import { authorizeFileAccess, validateActor } from "./authorization.js";
import type {
  FilepackRouter,
  ReadyFileRecord,
  UploadFileDescriptor,
} from "./index.js";
import { FilepackError, isFilepackError } from "./errors.js";
import { generateOpaqueId } from "./ids.js";
import { parseJsonValue } from "./json.js";
import {
  getRuntimeRoute,
  parseRouteInput,
  route,
  validateFileDescriptors,
  validateRouter,
} from "./routes.js";
import {
  createAttachmentDisposition,
  normalizeBasePath,
  serializeDownloadTarget,
  serializeUploadTarget,
} from "./targets.js";
import { expectFilepackError } from "../test/helpers.js";

const readyFile: ReadyFileRecord = {
  id: "file-1",
  ownerId: "owner-1",
  route: "documents",
  status: "ready",
  name: "report.pdf",
  contentType: "application/pdf",
  size: 3,
  routeMetadata: null,
  objectKey: "objects/one",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:01.000Z",
  readyAt: "2026-01-01T00:00:01.000Z",
};

function stringSchema(): StandardSchemaV1<string, { readonly label: string }> {
  return {
    "~standard": {
      version: 1,
      vendor: "test",
      types: undefined,
      validate(value) {
        return typeof value === "string"
          ? { value: { label: value } }
          : { issues: [{ message: "Expected a string" }] };
      },
    },
  };
}

describe("stable errors", () => {
  it("derives safe messages and retryability from stable codes", () => {
    const error = new FilepackError("OBJECT_NOT_READY", {
      cause: new Error("provider detail"),
    });

    expect(error).toMatchObject({
      name: "FilepackError",
      code: "OBJECT_NOT_READY",
      message: "The uploaded object is not ready yet.",
      retryable: true,
    });
    expect(isFilepackError(error)).toBe(true);
    expect(new FilepackError("FORBIDDEN").retryable).toBe(false);
  });
});

describe("opaque IDs", () => {
  it("generates non-sequential fixed-length identifiers", () => {
    const first = generateOpaqueId();
    const second = generateOpaqueId();

    expect(first).toMatch(/^[a-f0-9]{48}$/);
    expect(second).toMatch(/^[a-f0-9]{48}$/);
    expect(first).not.toBe(second);
  });
});

describe("JSON route metadata", () => {
  it("copies JSON-compatible values", () => {
    const input = { nested: [1, true, null, "value"] };
    const parsed = parseJsonValue(input);

    expect(parsed).toEqual(input);
    expect(parsed).not.toBe(input);
  });

  it("preserves hostile JSON keys without changing the output prototype", () => {
    const input: unknown = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"safe"}',
    );
    const parsed = parseJsonValue(input);

    expect(typeof parsed).toBe("object");
    expect(parsed).not.toBeNull();
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.hasOwn(parsed as object, "__proto__")).toBe(true);
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(input));
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it("accepts null-prototype objects and shared non-cyclic references", () => {
    const shared = { value: 1 };
    const input = Object.create(null) as Record<string, unknown>;
    input.left = shared;
    input.right = shared;

    expect(JSON.stringify(parseJsonValue(input))).toBe(
      '{"left":{"value":1},"right":{"value":1}}',
    );
  });

  it.each([undefined, Number.NaN, 1n, new Date(), new Map(), () => true])(
    "rejects non-JSON metadata %#",
    (value) => {
      expect(() => parseJsonValue(value)).toThrowError(
        expect.objectContaining({ code: "INVALID_ROUTE_METADATA" }),
      );
    },
  );

  it("rejects cyclic metadata", () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(() => parseJsonValue(cyclic)).toThrowError(
      expect.objectContaining({ code: "INVALID_ROUTE_METADATA" }),
    );
  });

  it("rejects sparse, decorated, accessor, and non-enumerable structures", () => {
    const sparse = new Array<unknown>(1);
    const decorated: unknown[] = [];
    Object.defineProperty(decorated, "extra", {
      value: true,
      enumerable: true,
    });
    const accessor = Object.defineProperty({}, "value", {
      get: () => 1,
      enumerable: true,
    });
    const hidden = Object.defineProperty({}, "value", {
      value: 1,
      enumerable: false,
    });

    for (const value of [sparse, decorated, accessor, hidden]) {
      expect(() => parseJsonValue(value)).toThrowError(
        expect.objectContaining({ code: "INVALID_ROUTE_METADATA" }),
      );
    }
  });

  it("enforces metadata depth, node, and encoded-size budgets", () => {
    let deep: unknown = null;
    for (let index = 0; index < 65; index += 1) {
      deep = [deep];
    }

    for (const value of [
      deep,
      new Array<unknown>(10_000).fill(null),
      Object.fromEntries(
        Array.from({ length: 10_000 }, (_, index) => [`key-${index}`, null]),
      ),
      "a".repeat(1024 * 1024),
    ]) {
      expect(() => parseJsonValue(value)).toThrowError(
        expect.objectContaining({ code: "INVALID_ROUTE_METADATA" }),
      );
    }
  });
});

describe("routes", () => {
  const documents = route({
    input: stringSchema(),
    accepts: ["application/pdf", "image/*"],
    maxFileSize: 10,
    maxFileCount: 2,
  });

  it("validates and persists parsed Standard Schema output", async () => {
    const router = { documents };
    validateRouter(router);
    const definition = getRuntimeRoute(router, "documents");

    await expect(parseRouteInput(definition, "invoice")).resolves.toEqual({
      input: { label: "invoice" },
      metadata: { label: "invoice" },
    });
    await expectFilepackError(
      parseRouteInput(definition, 42),
      "INVALID_ROUTE_INPUT",
    );
  });

  it("uses null metadata when no input schema exists", async () => {
    const definition = getRuntimeRoute(
      {
        images: route({
          accepts: ["image/*"],
          maxFileSize: 10,
          maxFileCount: 1,
        }),
      },
      "images",
    );

    await expect(parseRouteInput(definition, undefined)).resolves.toEqual({
      input: null,
      metadata: null,
    });
    await expectFilepackError(
      parseRouteInput(definition, null),
      "INVALID_ROUTE_INPUT",
    );
  });

  it("checks count, size, and case-insensitive MIME patterns", async () => {
    const definition = getRuntimeRoute({ documents }, "documents");
    expect(
      validateFileDescriptors(definition, [
        { name: "scan.png", type: "IMAGE/PNG", size: 10 },
      ]),
    ).toEqual([{ name: "scan.png", type: "image/png", size: 10 }]);
    await expectFilepackError(
      () =>
        validateFileDescriptors(definition, [
          { name: "archive.zip", type: "application/zip", size: 1 },
        ]),
      "FILE_TYPE_NOT_ALLOWED",
    );
    await expectFilepackError(
      () =>
        validateFileDescriptors(definition, [
          { name: "large.pdf", type: "application/pdf", size: 11 },
        ]),
      "FILE_TOO_LARGE",
    );
    await expectFilepackError(
      () =>
        validateFileDescriptors(definition, [
          { name: "one.pdf", type: "application/pdf", size: 1 },
          { name: "two.pdf", type: "application/pdf", size: 1 },
          { name: "three.pdf", type: "application/pdf", size: 1 },
        ]),
      "TOO_MANY_FILES",
    );
  });

  it("rejects invalid router configuration and unknown routes", async () => {
    await expectFilepackError(
      () => validateRouter({}),
      "INVALID_CONFIGURATION",
    );
    await expectFilepackError(
      () =>
        validateRouter({
          invalid: route({
            accepts: ["*/pdf"],
            maxFileSize: 10,
            maxFileCount: 1,
          }),
        }),
      "INVALID_CONFIGURATION",
    );
    await expectFilepackError(
      () =>
        validateRouter(
          new Proxy(
            { documents },
            {
              get: () => {
                throw new Error("hostile router");
              },
            },
          ),
        ),
      "INVALID_CONFIGURATION",
    );
    await expectFilepackError(
      () => getRuntimeRoute({ documents }, "missing"),
      "UNKNOWN_ROUTE",
    );
    for (const inherited of ["toString", "constructor", "__proto__"]) {
      await expectFilepackError(
        () => getRuntimeRoute({} as FilepackRouter, inherited),
        "UNKNOWN_ROUTE",
      );
    }
  });

  it("rejects wildcard client-declared MIME types", async () => {
    const definition = getRuntimeRoute({ documents }, "documents");
    await expectFilepackError(
      () =>
        validateFileDescriptors(definition, [
          { name: "wildcard", type: "image/*", size: 1 },
        ]),
      "INVALID_FILE_DESCRIPTOR",
    );
  });

  it("maps malformed runtime descriptor shapes to stable errors", async () => {
    const definition = getRuntimeRoute({ documents }, "documents");
    const sparse = new Array<UploadFileDescriptor>(1);
    const malformedEntries: readonly unknown[] = [
      null,
      1,
      [],
      Object.create({ name: "inherited" }),
      new Proxy(
        {},
        {
          getPrototypeOf: () => Object.prototype,
          get: () => {
            throw new Error("hostile descriptor");
          },
        },
      ),
    ];
    const hostileArray = new Proxy<UploadFileDescriptor[]>([], {
      get(target, property, receiver) {
        if (property === "length") {
          throw new Error("hostile array");
        }
        return Reflect.get(target, property, receiver);
      },
    });

    const malformedCollections: readonly unknown[] = [
      null,
      {},
      sparse,
      hostileArray,
      ...malformedEntries.map((entry) => [entry]),
    ];
    for (const files of malformedCollections) {
      await expectFilepackError(
        () =>
          validateFileDescriptors(
            definition,
            files as readonly UploadFileDescriptor[],
          ),
        "INVALID_FILE_DESCRIPTOR",
      );
    }
  });
});

describe("authorization", () => {
  it("requires a non-empty trusted actor ID", async () => {
    await expectFilepackError(() => validateActor({ id: "" }), "INVALID_ACTOR");
  });

  it("defaults file access to the owner", async () => {
    await expect(
      authorizeFileAccess(undefined, { id: "owner-1" }, readyFile, "download"),
    ).resolves.toBeUndefined();
    await expectFilepackError(
      authorizeFileAccess(undefined, { id: "owner-2" }, readyFile, "download"),
      "FORBIDDEN",
    );
  });

  it("supports explicit file authorization without bypassing false results", async () => {
    await expect(
      authorizeFileAccess(
        ({ action }) => action === "readMetadata",
        { id: "collaborator" },
        readyFile,
        "readMetadata",
      ),
    ).resolves.toBeUndefined();
    await expectFilepackError(
      authorizeFileAccess(() => false, { id: "owner-1" }, readyFile, "delete"),
      "FORBIDDEN",
    );
  });
});

describe("handler target projection", () => {
  it("normalizes instance paths and serializes exact upload/download routes", () => {
    const expiresAt = "2026-01-01T00:01:00.000Z";
    const basePath = normalizeBasePath("filepack/");

    expect(basePath).toBe("/filepack");
    expect(
      serializeUploadTarget(
        { kind: "handler", capability: "secret", expiresAt },
        "attempt / one",
        basePath,
      ),
    ).toEqual({
      kind: "single",
      url: "/filepack/uploads/attempt%20%2F%20one/content",
      method: "PUT",
      headers: { "x-filepack-upload-capability": "secret" },
      expiresAt,
    });
    expect(
      serializeDownloadTarget(
        {
          kind: "handler",
          capability: "download / one",
          delivery: "attachment",
          expiresAt,
        },
        basePath,
      ),
    ).toEqual({
      url: "/filepack/downloads/v1.download%20%2F%20one",
      expiresAt,
      delivery: "attachment",
    });
  });

  it("keeps direct targets and builds attachment-only disposition", () => {
    const expiresAt = "2026-01-01T00:01:00.000Z";
    expect(
      serializeDownloadTarget(
        {
          kind: "direct",
          url: "https://storage.test/file",
          method: "GET",
          delivery: "attachment",
          expiresAt,
        },
        "/ignored",
      ),
    ).toEqual({
      url: "https://storage.test/file",
      expiresAt,
      delivery: "attachment",
    });
    expect(createAttachmentDisposition('résumé "final".pdf')).toBe(
      "attachment; filename=\"download\"; filename*=UTF-8''%72%C3%A9%73%75%6D%C3%A9%20%22%66%69%6E%61%6C%22%2E%70%64%66",
    );
  });
});
