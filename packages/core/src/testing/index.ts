/**
 * Runner-neutral adapter contract cases for Filepack adapter authors.
 *
 * @module
 */

export {
  assertContract,
  assertContractRejects,
  type AdapterContractCase,
} from "./contract-case.js";
export {
  objectStorageContract,
  multipartObjectStorageContract,
  type DirectDownloadTransferInput,
  type DirectObjectStorageContractOptions,
  type DirectPreparedDownload,
  type DirectPreparedUpload,
  type DirectUploadTransferInput,
  type HandlerObjectStorageContractOptions,
  type ObjectStorageContractBaseOptions,
  type ObjectStorageContractOptions,
  type MultipartObjectStorageContractOptions,
  type MultipartPartTransferInput,
} from "./object-storage-contract.js";
export {
  fileRecordStoreContract,
  type FileRecordStoreContractOptions,
} from "./file-record-store-contract.js";
