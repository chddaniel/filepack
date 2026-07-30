import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const packages = [
  "packages/core",
  "packages/client",
  "packages/adapter-memory",
  "packages/adapter-drizzle",
  "packages/storage-local",
  "packages/storage-s3",
];
const packageMetadataEntries = [
  "package/package.json",
  "package/README.md",
  "package/LICENSE",
  "package/CHANGELOG.md",
];
const temporaryDirectory = mkdtempSync(join(tmpdir(), "filepack-release-"));

try {
  const tarballs = [];
  for (const packageDirectory of packages) {
    const absoluteDirectory = join(root, packageDirectory);
    run("pnpm", ["exec", "publint", absoluteDirectory], root);

    const before = new Set(readdirSync(temporaryDirectory));
    run(
      "pnpm",
      ["pack", "--pack-destination", temporaryDirectory],
      absoluteDirectory,
    );
    const tarballName = readdirSync(temporaryDirectory).find(
      (name) => !before.has(name) && name.endsWith(".tgz"),
    );
    if (tarballName === undefined) {
      throw new Error(
        `pnpm pack did not create a tarball for ${packageDirectory}.`,
      );
    }
    const tarball = join(temporaryDirectory, tarballName);
    validateTarball(tarball, expectedPackageEntries(absoluteDirectory));
    tarballs.push(tarball);
  }

  validateExternalConsumer(tarballs);
  console.log(`Validated ${tarballs.length} publishable package tarballs.`);
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true });
}

function validateTarball(tarball, expectedDistEntries) {
  const entries = tarballEntries(tarball);
  const entrySet = new Set(entries);
  validateAllowedEntries(tarball, entries, expectedDistEntries);
  validateRequiredOutputs(tarball, entrySet, expectedDistEntries);

  const manifest = readTarballManifest(tarball);
  validatePublicManifest(manifest);
  validateReleaseVersion(manifest);
  validateExportTargets(manifest, entrySet);
}

function tarballEntries(tarball) {
  return output("tar", ["-tzf", tarball], root).split("\n").filter(Boolean);
}

function validateAllowedEntries(tarball, entries, expectedDistEntries) {
  const allowed = new Set([...expectedDistEntries, ...packageMetadataEntries]);
  const unexpected = entries.filter((entry) => !allowed.has(entry));
  if (unexpected.length > 0) {
    throw new Error(
      `${basename(tarball)} contains unexpected files:\n${unexpected.join("\n")}`,
    );
  }
}

function validateRequiredOutputs(tarball, entries, expectedDistEntries) {
  const missingOutputs = expectedDistEntries.filter(
    (entry) => !entries.has(entry),
  );
  if (missingOutputs.length > 0) {
    throw new Error(
      `${basename(tarball)} is missing build outputs:\n${missingOutputs.join("\n")}`,
    );
  }
}

function readTarballManifest(tarball) {
  return JSON.parse(
    output("tar", ["-xOf", tarball, "package/package.json"], root),
  );
}

function validatePublicManifest(manifest) {
  const publicPackage =
    manifest.private !== true && manifest.publishConfig?.access === "public";
  if (!publicPackage) {
    throw new Error(`${manifest.name} is not configured for public access.`);
  }
}

function validateReleaseVersion(manifest) {
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version)) {
    throw new Error(`${manifest.name} has an invalid release version.`);
  }
}

function validateExportTargets(manifest, entries) {
  for (const target of exportTargets(manifest.exports)) {
    const entry = `package/${target.replace(/^\.\//, "")}`;
    if (!entries.has(entry)) {
      throw new Error(`${manifest.name} export target ${target} is absent.`);
    }
  }
}

function expectedPackageEntries(packageDirectory) {
  const buildConfig = JSON.parse(
    readFileSync(join(packageDirectory, "tsconfig.build.json"), "utf8"),
  );
  if (
    buildConfig.compilerOptions?.rootDir !== "src" ||
    buildConfig.compilerOptions?.outDir !== "dist"
  ) {
    throw new Error(
      `${packageDirectory} must build from src to dist for release validation.`,
    );
  }

  return sourceFiles(join(packageDirectory, "src"))
    .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"))
    .flatMap((path) => {
      const base = path.slice(0, -3);
      return [
        `package/dist/${base}.js`,
        `package/dist/${base}.d.ts`,
        `package/dist/${base}.d.ts.map`,
      ];
    });
}

function sourceFiles(directory, prefix = "") {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relative =
      prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
    return entry.isDirectory()
      ? sourceFiles(join(directory, entry.name), relative)
      : [relative];
  });
}

function exportTargets(value) {
  if (typeof value === "string") {
    return [value];
  }
  if (value === null || typeof value !== "object") {
    return [];
  }
  return Object.values(value).flatMap(exportTargets);
}

function validateExternalConsumer(tarballs) {
  const consumer = join(temporaryDirectory, "consumer");
  mkdirSync(consumer);
  run("npm", ["init", "--yes"], consumer);
  const consumerManifestPath = join(consumer, "package.json");
  const consumerManifest = JSON.parse(
    readFileSync(consumerManifestPath, "utf8"),
  );
  writeFileSync(
    consumerManifestPath,
    `${JSON.stringify({ ...consumerManifest, type: "module" }, null, 2)}\n`,
  );
  run(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      ...tarballs,
      "drizzle-orm@0.45.2",
      "@types/node@^20.0.0",
    ],
    consumer,
  );

  writeFileSync(
    join(consumer, "runtime.mjs"),
    [
      'import * as core from "@filepack/core";',
      'import * as client from "@filepack/client";',
      'import * as memory from "@filepack/adapter-memory";',
      'import * as drizzle from "@filepack/adapter-drizzle";',
      'import * as local from "@filepack/storage-local";',
      'import * as s3 from "@filepack/storage-s3";',
      "for (const module of [core, client, memory, drizzle, local, s3]) {",
      "  if (Object.keys(module).length === 0) throw new Error('empty package export');",
      "}",
      "",
    ].join("\n"),
  );
  run(process.execPath, ["runtime.mjs"], consumer);

  writeFileSync(
    join(consumer, "index.ts"),
    [
      'import { createFilepack, route, type FileRecordStore } from "@filepack/core";',
      'import { createFilepackClient } from "@filepack/client";',
      'import { memoryAdapter } from "@filepack/adapter-memory";',
      'import { drizzleAdapter, migrationSql } from "@filepack/adapter-drizzle";',
      'import { localAdapter } from "@filepack/storage-local";',
      'import { r2Adapter, s3Adapter } from "@filepack/storage-s3";',
      "void [createFilepack, route, createFilepackClient, memoryAdapter];",
      "void [drizzleAdapter, migrationSql, localAdapter, r2Adapter, s3Adapter];",
      "const records: FileRecordStore = memoryAdapter();",
      "void records;",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          lib: ["ES2022", "DOM", "DOM.Iterable"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          noEmit: true,
          skipLibCheck: true,
          strict: true,
          target: "ES2022",
        },
        include: ["index.ts"],
      },
      null,
      2,
    ),
  );
  run(
    process.execPath,
    [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.json"],
    consumer,
  );
  validateFilepackDeclarations(consumer);
}

function validateFilepackDeclarations(consumer) {
  const configPath = join(consumer, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error !== undefined) {
    throw new Error(
      ts.formatDiagnosticsWithColorAndContext([config.error], diagnosticHost),
    );
  }
  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    consumer,
    { skipLibCheck: false },
    configPath,
  );
  const installedFilepackRoot = join(consumer, "node_modules", "@filepack");
  const installedDeclarations = sourceFiles(installedFilepackRoot)
    .filter((path) => path.endsWith(".d.ts"))
    .map((path) => join(installedFilepackRoot, path));
  const coreTestingDeclaration = canonicalPath(
    join(installedFilepackRoot, "core", "dist", "testing", "index.d.ts"),
  );
  if (
    !installedDeclarations.some(
      (declaration) => canonicalPath(declaration) === coreTestingDeclaration,
    )
  ) {
    throw new Error("Installed @filepack/core/testing declaration is absent.");
  }
  const program = ts.createProgram({
    rootNames: [...new Set([...parsed.fileNames, ...installedDeclarations])],
    options: parsed.options,
  });
  const programFiles = new Set(
    program
      .getSourceFiles()
      .map((sourceFile) => canonicalPath(sourceFile.fileName)),
  );
  const missingDeclarations = installedDeclarations.filter(
    (declaration) => !programFiles.has(canonicalPath(declaration)),
  );
  if (missingDeclarations.length > 0) {
    throw new Error(
      `TypeScript program omitted installed Filepack declarations:\n${missingDeclarations.join("\n")}`,
    );
  }

  const filepackRoot = canonicalPath(
    join(consumer, "node_modules", "@filepack") + "/",
  );
  const consumerEntry = canonicalPath(join(consumer, "index.ts"));
  const diagnostics = ts.getPreEmitDiagnostics(program).filter((diagnostic) => {
    if (diagnostic.file === undefined) {
      return true;
    }
    const fileName = canonicalPath(diagnostic.file.fileName);
    return fileName === consumerEntry || fileName.startsWith(filepackRoot);
  });
  if (diagnostics.length > 0) {
    throw new Error(
      `Filepack declaration validation failed:\n${ts.formatDiagnosticsWithColorAndContext(
        diagnostics,
        diagnosticHost,
      )}`,
    );
  }
  console.log(
    `Validated ${installedDeclarations.length} installed Filepack declarations, including @filepack/core/testing.`,
  );
}

function canonicalPath(path) {
  const normalized = path.replaceAll("\\", "/");
  return ts.sys.useCaseSensitiveFileNames
    ? normalized
    : normalized.toLowerCase();
}

const diagnosticHost = {
  getCanonicalFileName: canonicalPath,
  getCurrentDirectory: () => root,
  getNewLine: () => "\n",
};

function output(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed:\n${result.stdout}${result.stderr}`,
    );
  }
  return result.stdout;
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed.`);
  }
}
