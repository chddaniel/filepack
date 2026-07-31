import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { canonicalizeJson } from "./package-tarball.mjs";
import {
  calculateIntegrity,
  hasMatchingRegistryVersion,
  parseArguments,
  publishArguments,
  validateManifest,
  validateNpmVersion,
  validateReleaseTag,
} from "./publish-packages.mjs";

test("canonicalizes nested manifest objects without reordering arrays", () => {
  assert.deepEqual(
    canonicalizeJson({ z: 1, a: { d: 4, b: 2 }, list: [{ z: 3, a: 1 }] }),
    { a: { b: 2, d: 4 }, list: [{ a: 1, z: 3 }], z: 1 },
  );
});

test("parses one release tag and optional dry-run mode", () => {
  assert.deepEqual(
    parseArguments(["--", "--publish", "--release-tag", "release-0.1.0"]),
    {
      dryRun: false,
      releaseTag: "release-0.1.0",
    },
  );
  assert.deepEqual(
    parseArguments(["--dry-run", "--release-tag", "release-2026-07-30.1"]),
    {
      dryRun: true,
      releaseTag: "release-2026-07-30.1",
    },
  );
});

test("requires an explicit publish or dry-run mode", () => {
  assert.throws(
    () => parseArguments(["--release-tag", "release-0.1.0"]),
    /Exactly one of --publish or --dry-run is required/,
  );
  assert.throws(
    () =>
      parseArguments([
        "--publish",
        "--dry-run",
        "--release-tag",
        "release-0.1.0",
      ]),
    /Exactly one of --publish or --dry-run is required/,
  );
});

test("rejects missing, malformed, and extra release arguments", () => {
  assert.throws(
    () => parseArguments(["--publish"]),
    /--release-tag is required/,
  );
  assert.throws(
    () => parseArguments(["--publish", "--release-tag", "v0.1.0"]),
    /must start with release-/,
  );
  assert.throws(
    () =>
      parseArguments(["--publish", "--release-tag", "release-0.1.0", "extra"]),
    /Unknown argument/,
  );
});

test("accepts safe release tags only", () => {
  assert.equal(validateReleaseTag("release-0.1.0"), "release-0.1.0");
  assert.equal(
    validateReleaseTag("release-2026-07-30.1"),
    "release-2026-07-30.1",
  );
  assert.throws(() => validateReleaseTag("release-../main"), /invalid/);
  assert.throws(() => validateReleaseTag("release-latest@1"), /invalid/);
});

test("requires npm with trusted-publishing support", () => {
  assert.doesNotThrow(() => validateNpmVersion("11.15.0"));
  assert.doesNotThrow(() => validateNpmVersion("12.0.1"));
  assert.throws(() => validateNpmVersion("11.14.9"), /npm 11.15.0 or newer/);
  assert.throws(
    () => validateNpmVersion("invalid"),
    /Cannot parse npm version/,
  );
});

test("publishes only stable, public, non-placeholder package versions", () => {
  const manifest = {
    name: "@filepack/core",
    publishConfig: { access: "public" },
    version: "0.1.0",
  };
  assert.doesNotThrow(() => validateManifest(manifest, "@filepack/core"));
  assert.throws(
    () => validateManifest({ ...manifest, version: "0.0.0" }, "@filepack/core"),
    /stable release version/,
  );
  assert.throws(
    () =>
      validateManifest(
        { ...manifest, version: "0.2.0-beta.1" },
        "@filepack/core",
      ),
    /stable release version/,
  );
  assert.throws(
    () =>
      validateManifest(
        { ...manifest, publishConfig: { access: "restricted" } },
        "@filepack/core",
      ),
    /not configured for public publishing/,
  );
});

test("calculates registry-compatible sha512 integrity", () => {
  const bytes = Buffer.from("filepack");
  const expected = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  assert.equal(calculateIntegrity(bytes), expected);
});

test("resumes only when the immutable registry tarball is identical", () => {
  assert.equal(
    hasMatchingRegistryVersion("@filepack/core@0.1.0", "sha512-local", null),
    false,
  );
  assert.equal(
    hasMatchingRegistryVersion(
      "@filepack/core@0.1.0",
      "sha512-same",
      "sha512-same",
    ),
    true,
  );
  assert.throws(
    () =>
      hasMatchingRegistryVersion(
        "@filepack/core@0.1.0",
        "sha512-local",
        "sha512-other",
      ),
    /exists with different contents/,
  );
});

test("publishes a packed public tarball without lifecycle scripts", () => {
  assert.deepEqual(publishArguments("/tmp/filepack-core.tgz"), [
    "publish",
    "/tmp/filepack-core.tgz",
    "--access",
    "public",
    "--ignore-scripts",
  ]);
});
