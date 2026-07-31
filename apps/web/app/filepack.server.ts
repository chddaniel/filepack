import "server-only";

import { join } from "node:path";
import { tmpdir } from "node:os";

import { memoryAdapter } from "@filepack/adapter-memory";
import { createFilepack, route } from "@filepack/core";
import { localAdapter } from "@filepack/storage-local";

const playgroundRoutes = {
  documents: route({
    accepts: ["*/*"],
    maxFileSize: 25 * 1024 * 1024,
    maxFileCount: 1,
  }),
} as const;

export type PlaygroundFilepackRouter = typeof playgroundRoutes;

const filepack = createFilepack({
  routes: playgroundRoutes,
  records: memoryAdapter(),
  storage: localAdapter({
    directory: join(tmpdir(), "filepack-playground", String(process.pid)),
  }),
});

export const playgroundHandler = filepack.handler({
  auth: () =>
    process.env.NODE_ENV === "development"
      ? { id: "filepack-playground-user" }
      : null,
});
