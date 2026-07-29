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
[API reference](https://github.com/chddaniel/filepack/blob/main/docs/API_REFERENCE.md)
for the approved direct lifecycle surface. Terminal attempts use trusted
zero-byte object markers and durable settlement cleanup. Web handler and
browser client remain separate milestones.
