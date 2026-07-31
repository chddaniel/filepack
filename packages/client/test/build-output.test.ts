import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { TypeInferenceFixture } from "./types.test-d.js";

describe("@filepack/client build output", () => {
  it("contains no runtime import of @filepack/core", async () => {
    expectTypeOf<TypeInferenceFixture>().toBeObject();
    const directory = fileURLToPath(new URL("../dist/", import.meta.url));
    const files = (await readdir(directory)).filter((file) =>
      file.endsWith(".js"),
    );
    expect(files.length).toBeGreaterThan(0);

    for (const file of files) {
      const source = await readFile(
        new URL(`../dist/${file}`, import.meta.url),
        "utf8",
      );
      expect(source).not.toContain("@filepack/core");
    }
  });
});
