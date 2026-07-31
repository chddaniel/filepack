import type { StandardSchemaV1 } from "@standard-schema/spec";

// Compile-time route inference fixture.
import { route } from "@filepack/core";
import type { FilepackClient } from "../src/index.js";

declare const schema: StandardSchemaV1<
  { readonly conversationId: string },
  { readonly conversationId: string; readonly normalized: true }
>;

const routes = {
  attachments: route({
    input: schema,
    accepts: ["application/pdf"],
    maxFileSize: 10,
    maxFileCount: 2,
  }),
  avatars: route({
    accepts: ["image/*"],
    maxFileSize: 10,
    maxFileCount: 1,
  }),
} as const;
void routes;

export type TypeInferenceFixture = typeof routes;

declare const client: FilepackClient<typeof routes>;
declare const file: File;
declare const blob: Blob;

client.upload({
  route: "attachments",
  input: { conversationId: "conversation-1" },
  files: [file, { blob, name: "document.pdf" }],
});

client.upload({ route: "avatars", files: [file] });
client.upload({ route: "avatars", input: undefined, files: [file] });

// @ts-expect-error Schema-backed route requires route input.
client.upload({
  route: "attachments",
  files: [file],
});

client.upload({
  route: "attachments",
  // @ts-expect-error Route input preserves the schema input shape.
  input: { conversation: "conversation-1" },
  files: [file],
});

client.upload({
  // @ts-expect-error Unknown route names are rejected.
  route: "missing",
  files: [file],
});

client.upload({
  route: "avatars",
  // @ts-expect-error Schema-free routes accept no input value.
  input: { conversationId: "conversation-1" },
  files: [file],
});
