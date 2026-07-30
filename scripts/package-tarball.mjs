import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export function canonicalizeJson(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => [key, canonicalizeJson(entry)]),
  );
}

export function packPublicPackage(packageDirectory, destination) {
  const stagingDirectory = mkdtempSync(join(destination, ".filepack-pack-"));
  try {
    const rawDirectory = join(stagingDirectory, "raw");
    const unpackedDirectory = join(stagingDirectory, "unpacked");
    mkdirSync(rawDirectory);
    mkdirSync(unpackedDirectory);

    run("pnpm", ["pack", "--pack-destination", rawDirectory], packageDirectory);
    const rawTarball = singleTarball(rawDirectory);
    run("tar", ["-xzf", rawTarball, "-C", unpackedDirectory], destination);

    const packedPackageDirectory = join(unpackedDirectory, "package");
    const manifestPath = join(packedPackageDirectory, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(
      manifestPath,
      `${JSON.stringify(canonicalizeJson(manifest), null, 2)}\n`,
    );

    const before = new Set(readdirSync(destination));
    run(
      "npm",
      [
        "pack",
        packedPackageDirectory,
        "--pack-destination",
        destination,
        "--ignore-scripts",
      ],
      destination,
    );
    const tarballName = readdirSync(destination).find(
      (name) => !before.has(name) && name.endsWith(".tgz"),
    );
    if (tarballName === undefined) {
      throw new Error(
        `npm pack did not create a tarball for ${packageDirectory}.`,
      );
    }
    return join(destination, tarballName);
  } finally {
    rmSync(stagingDirectory, { recursive: true, force: true });
  }
}

function singleTarball(directory) {
  const tarballs = readdirSync(directory).filter((name) =>
    name.endsWith(".tgz"),
  );
  if (tarballs.length !== 1) {
    throw new Error(`Expected one packed tarball in ${directory}.`);
  }
  return join(directory, tarballs[0]);
}

function run(program, arguments_, cwd) {
  const result = spawnSync(program, arguments_, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status === 0) {
    return;
  }
  const details = [result.error?.message, result.stdout, result.stderr]
    .filter((value) => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim())
    .join("\n");
  throw new Error(
    `${program} ${arguments_.join(" ")} failed${
      details.length === 0 ? "." : `:\n${details}`
    }`,
  );
}
