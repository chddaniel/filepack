# Filepack playground

Private Next.js App Router example. It is not a published UI or framework
package.

The page uploads a selected file through `@filepack/client` to a real Filepack
Web handler. Server configuration uses `@filepack/core`, development-only
memory records, and development-only local storage under the operating
system's temporary directory.

```sh
pnpm --filter filepack-playground... build
pnpm --filter filepack-playground dev
```

Open `http://localhost:3000`, select one file, and start the upload. The page
shows transfer progress, pause, resume, cancel, safe errors, and the completed
stable file ID.

The fixed demo actor is enabled only when `NODE_ENV=development`. Production
requests are unauthenticated and fail closed. Replace the demo auth hook,
memory record adapter, and local storage before using this app outside local
development.

Browser evidence is separate from ordinary unit tests:

```sh
pnpm --filter filepack-playground exec playwright install chromium
pnpm --filter filepack-playground test:e2e
```
