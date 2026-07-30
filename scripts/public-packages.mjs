export const publicPackages = Object.freeze([
  { directory: "packages/core", name: "@filepack/core" },
  { directory: "packages/client", name: "@filepack/client" },
  { directory: "packages/adapter-memory", name: "@filepack/adapter-memory" },
  {
    directory: "packages/adapter-drizzle",
    name: "@filepack/adapter-drizzle",
  },
  { directory: "packages/storage-local", name: "@filepack/storage-local" },
  { directory: "packages/storage-s3", name: "@filepack/storage-s3" },
]);
