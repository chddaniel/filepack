import { describe, it } from "vitest";
import {
  fileRecordStoreContract,
  objectStorageContract,
  type AdapterContractCase,
} from "../src/testing/index.js";
import { FakeFileRecordStore, FakeObjectStorage } from "./fakes.js";

registerContract(
  "fake FileRecordStore",
  fileRecordStoreContract({ createStore: () => new FakeFileRecordStore() }),
);

registerContract(
  "fake handler ObjectStorage",
  objectStorageContract({
    delivery: "handler",
    createStorage: () => new FakeObjectStorage(),
  }),
);

registerContract(
  "fake direct ObjectStorage",
  objectStorageContract({
    delivery: "direct",
    createStorage() {
      const storage = new FakeObjectStorage();
      storage.uploadKind = "direct";
      storage.downloadKind = "direct";
      return storage;
    },
    async upload({ storage, target, contentType, body }) {
      if (!(storage instanceof FakeObjectStorage)) {
        throw new Error("expected fake storage");
      }
      await storage.executeDirectUpload(target, contentType, body);
    },
    async download({ storage, target }) {
      if (!(storage instanceof FakeObjectStorage)) {
        throw new Error("expected fake storage");
      }
      return storage.executeDirectDownload(target);
    },
  }),
);

function registerContract(
  name: string,
  cases: readonly AdapterContractCase[],
): void {
  describe(name, () => {
    for (const contractCase of cases) {
      it(contractCase.name, contractCase.run);
    }
  });
}
