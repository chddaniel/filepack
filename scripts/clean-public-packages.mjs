import { rmSync } from "node:fs";
import { resolve } from "node:path";

import { publicPackages } from "./public-packages.mjs";

const root = resolve(import.meta.dirname, "..");

for (const { directory: packageDirectory } of publicPackages) {
  rmSync(resolve(root, packageDirectory, "dist"), {
    recursive: true,
    force: true,
  });
}

console.log(`Cleaned ${publicPackages.length} public package outputs.`);
