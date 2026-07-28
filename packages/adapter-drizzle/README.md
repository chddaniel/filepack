# @filepack/adapter-drizzle

Transactional PostgreSQL implementation of Filepack's `FileRecordStore` using
Drizzle ORM.

```ts
import { drizzle } from "drizzle-orm/postgres-js";
import {
  drizzleAdapter,
  filepackRecordsSchema,
} from "@filepack/adapter-drizzle";

const db = drizzle(postgresClient, { schema: filepackRecordsSchema });
const records = drizzleAdapter(db);
```

Apply the exported `migrationSql` through the host migration system before
startup. The adapter never creates or changes tables automatically.
