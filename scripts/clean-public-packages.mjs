import { rmSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const packageDirectories = [
  "packages/core",
  "packages/client",
  "packages/adapter-memory",
  "packages/adapter-drizzle",
  "packages/storage-local",
  "packages/storage-s3",
];

for (const packageDirectory of packageDirectories) {
  rmSync(resolve(root, packageDirectory, "dist"), {
    recursive: true,
    force: true,
  });
}

console.log(`Cleaned ${packageDirectories.length} public package outputs.`);
