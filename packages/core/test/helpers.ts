import { expect } from "vitest";
import { FilepackError, type FilepackErrorCode } from "../src/index.js";

/** Asserts that an operation fails with a specific stable Filepack code. */
export async function expectFilepackError(
  operation: Promise<unknown> | (() => unknown),
  code: FilepackErrorCode,
): Promise<FilepackError> {
  try {
    if (typeof operation === "function") {
      await operation();
    } else {
      await operation;
    }
  } catch (error) {
    expect(error).toBeInstanceOf(FilepackError);
    expect(error).toMatchObject({ code });
    return error as FilepackError;
  }
  throw new Error(`Expected FilepackError ${code}`);
}
