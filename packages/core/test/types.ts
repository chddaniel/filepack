import type { StandardSchemaV1 } from "@standard-schema/spec";
import { createFilepack, route, type RouteInput } from "../src/index.js";
import { FakeFileRecordStore, FakeObjectStorage } from "./fakes.js";

declare const schema: StandardSchemaV1<
  { readonly label: string },
  { readonly label: string; readonly normalized: true }
>;

const routes = {
  documents: route({
    input: schema,
    accepts: ["application/pdf"],
    maxFileSize: 10,
    maxFileCount: 1,
    authorizeUpload({ actor, input }) {
      return actor.id === input.label;
    },
  }),
  images: route({
    accepts: ["image/*"],
    maxFileSize: 10,
    maxFileCount: 1,
    authorizeUpload({ input }) {
      return input === null;
    },
  }),
} as const;

type DocumentInput = RouteInput<(typeof routes)["documents"]>;
const validInput: DocumentInput = { label: "owner" };
void validInput;

const api = createFilepack({
  routes,
  storage: new FakeObjectStorage(),
  records: new FakeFileRecordStore(),
});

const handler = api.handler({ auth: () => ({ id: "owner" }) });
const dispatch: (request: Request) => Promise<Response> = handler.fetch;
void dispatch;

void api.createUploadPlans({
  actor: { id: "owner" },
  route: "documents",
  routeInput: { label: "owner" },
  files: [{ name: "a.pdf", type: "application/pdf", size: 1 }],
});

void api.createUploadPlans({
  actor: { id: "owner" },
  route: "images",
  routeInput: undefined,
  files: [{ name: "a.png", type: "image/png", size: 1 }],
});

void api.createUploadPlans({
  actor: { id: "owner" },
  route: "documents",
  // @ts-expect-error Documents require their schema input.
  routeInput: undefined,
  files: [{ name: "a.pdf", type: "application/pdf", size: 1 }],
});

void api.createUploadPlans({
  actor: { id: "owner" },
  // @ts-expect-error Unknown route keys are rejected.
  route: "missing",
  routeInput: undefined,
  files: [{ name: "a.pdf", type: "application/pdf", size: 1 }],
});
