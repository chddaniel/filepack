# `@filepack/core`

Framework-neutral Filepack lifecycle, route, authorization, error, and adapter
contracts.

```sh
pnpm add @filepack/core
```

The main export provides `createFilepack`, `route`, stable errors, domain types,
and the `ObjectStorage` and `FileRecordStore` contracts. Adapter packages use
runner-neutral contract cases from `@filepack/core/testing`.

See the repository
[M1 API reference](https://github.com/chddaniel/filepack/blob/main/docs/API_REFERENCE.md)
for the approved direct lifecycle surface. The Web handler, browser client,
and concrete adapters are separate milestones.
