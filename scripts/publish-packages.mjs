import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { packPublicPackage } from "./package-tarball.mjs";
import { publicPackages } from "./public-packages.mjs";

const root = resolve(import.meta.dirname, "..");
const minimumNpmVersion = [11, 15, 0];

export function parseArguments(arguments_) {
  let dryRun = false;
  let publish = false;
  let releaseTag;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === "--") {
      continue;
    }
    if (argument === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (argument === "--publish") {
      publish = true;
      continue;
    }
    if (argument === "--release-tag") {
      releaseTag = arguments_[index + 1];
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }

  if (releaseTag === undefined) {
    throw new Error("--release-tag is required.");
  }
  if (dryRun === publish) {
    throw new Error("Exactly one of --publish or --dry-run is required.");
  }

  return { dryRun, releaseTag: validateReleaseTag(releaseTag) };
}

export function validateReleaseTag(releaseTag) {
  if (!releaseTag.startsWith("release-")) {
    throw new Error("Release tag must start with release-.");
  }
  if (!/^release-[0-9A-Za-z]+(?:[._-][0-9A-Za-z]+)*$/.test(releaseTag)) {
    throw new Error(`Release tag ${releaseTag} is invalid.`);
  }
  return releaseTag;
}

export function validateNpmVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-|$)/.exec(version.trim());
  if (match === null) {
    throw new Error(`Cannot parse npm version: ${version}`);
  }
  const actual = match.slice(1).map(Number);
  for (let index = 0; index < minimumNpmVersion.length; index += 1) {
    if (actual[index] > minimumNpmVersion[index]) {
      return;
    }
    if (actual[index] < minimumNpmVersion[index]) {
      throw new Error("npm 11.15.0 or newer is required.");
    }
  }
}

export function calculateIntegrity(bytes) {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

export function publishArguments(tarball) {
  return ["publish", tarball, "--access", "public", "--ignore-scripts"];
}

export function hasMatchingRegistryVersion(
  packageVersion,
  localIntegrity,
  registryIntegrity,
) {
  if (registryIntegrity === null) {
    return false;
  }
  if (registryIntegrity !== localIntegrity) {
    throw new Error(
      `${packageVersion} exists with different contents. ` +
        `Local ${localIntegrity}; registry ${registryIntegrity}.`,
    );
  }
  return true;
}

export function main(arguments_ = process.argv.slice(2)) {
  const options = parseArguments(arguments_);
  validateReleaseState(options.releaseTag);
  validateNpmVersion(output("npm", ["--version"], root));

  const temporaryDirectory = mkdtempSync(join(tmpdir(), "filepack-publish-"));
  try {
    const releases = publicPackages.map((publicPackage) =>
      prepareRelease(publicPackage, temporaryDirectory),
    );
    preflightRegistry(releases);

    for (const release of releases) {
      if (release.registryIntegrity !== null) {
        console.log(
          `Skip ${release.name}@${release.version}: identical registry tarball exists.`,
        );
        continue;
      }
      if (options.dryRun) {
        console.log(`Would publish ${release.name}@${release.version}.`);
        continue;
      }
      run("npm", publishArguments(release.tarball), root, "inherit");
    }

    const action = options.dryRun ? "Checked" : "Published";
    console.log(
      `${action} ${releases.length} Filepack package versions for ${options.releaseTag}.`,
    );
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function validateReleaseState(releaseTag) {
  const status = output("git", ["status", "--porcelain"], root);
  if (status.length > 0) {
    throw new Error("Release worktree must be clean.");
  }

  const head = output("git", ["rev-parse", "HEAD"], root);
  const taggedCommit = output(
    "git",
    ["rev-list", "-n", "1", `refs/tags/${releaseTag}`],
    root,
  );
  if (head !== taggedCommit) {
    throw new Error(`${releaseTag} must point at current HEAD ${head}.`);
  }

  const ancestry = command("git", [
    "merge-base",
    "--is-ancestor",
    head,
    "origin/main",
  ]);
  if (ancestry.status !== 0) {
    throw new Error(`${releaseTag} must point at a commit on origin/main.`);
  }
}

function prepareRelease(publicPackage, temporaryDirectory) {
  const packageDirectory = join(root, publicPackage.directory);
  const sourceManifest = readManifest(join(packageDirectory, "package.json"));
  validateManifest(sourceManifest, publicPackage.name);

  const tarball = packPublicPackage(packageDirectory, temporaryDirectory);
  const packedManifest = JSON.parse(
    output("tar", ["-xOf", tarball, "package/package.json"], root),
  );
  validateManifest(packedManifest, publicPackage.name);
  if (packedManifest.version !== sourceManifest.version) {
    throw new Error(`${publicPackage.name} packed with an unexpected version.`);
  }

  return {
    integrity: calculateIntegrity(readFileSync(tarball)),
    name: packedManifest.name,
    registryIntegrity: null,
    tarball,
    version: packedManifest.version,
  };
}

export function validateManifest(manifest, expectedName) {
  if (manifest.name !== expectedName) {
    throw new Error(`${expectedName} has an unexpected package name.`);
  }
  if (
    manifest.private === true ||
    manifest.publishConfig?.access !== "public"
  ) {
    throw new Error(`${expectedName} is not configured for public publishing.`);
  }
  if (
    manifest.version === "0.0.0" ||
    !/^\d+\.\d+\.\d+$/.test(manifest.version)
  ) {
    throw new Error(`${expectedName} needs a stable release version.`);
  }
}

function preflightRegistry(releases) {
  for (const release of releases) {
    release.registryIntegrity = registryIntegrity(
      `${release.name}@${release.version}`,
    );
    hasMatchingRegistryVersion(
      `${release.name}@${release.version}`,
      release.integrity,
      release.registryIntegrity,
    );
  }
}

function registryIntegrity(packageVersion) {
  const result = command("npm", [
    "view",
    packageVersion,
    "dist.integrity",
    "--json",
  ]);
  if (result.status === 0) {
    const integrity = JSON.parse(result.stdout);
    if (typeof integrity !== "string" || !integrity.startsWith("sha512-")) {
      throw new Error(`${packageVersion} has no valid registry integrity.`);
    }
    return integrity;
  }
  const diagnostic = `${result.stdout}\n${result.stderr}`;
  if (diagnostic.includes("E404")) {
    return null;
  }
  throw commandError("npm", ["view", packageVersion], result);
}

function readManifest(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function output(program, arguments_, cwd) {
  const result = command(program, arguments_, cwd);
  if (result.status !== 0) {
    throw commandError(program, arguments_, result);
  }
  return result.stdout.trim();
}

function run(program, arguments_, cwd, stdio = "pipe") {
  const result = command(program, arguments_, cwd, stdio);
  if (result.status !== 0) {
    throw commandError(program, arguments_, result);
  }
}

function command(program, arguments_, cwd = root, stdio = "pipe") {
  return spawnSync(program, arguments_, {
    cwd,
    encoding: "utf8",
    stdio: stdio === "inherit" ? "inherit" : ["ignore", "pipe", "pipe"],
  });
}

function commandError(program, arguments_, result) {
  const details = [result.error?.message, result.stdout, result.stderr]
    .filter((value) => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim())
    .join("\n");
  return new Error(
    `${program} ${arguments_.join(" ")} failed${
      details.length === 0 ? "." : `:\n${details}`
    }`,
  );
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
