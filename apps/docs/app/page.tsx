import styles from "./page.module.css";

const guides = [
  ["MVP", "Current v0 scope and explicit non-goals", "docs/MVP.md"],
  [
    "API reference",
    "Server, client, and adapter contracts",
    "docs/API_REFERENCE.md",
  ],
  [
    "Object storage",
    "Local, S3, R2, CORS, and provider proof",
    "docs/OBJECT_STORAGE.md",
  ],
  [
    "Operations",
    "Expiry, cleanup, reconciliation, and recovery",
    "docs/OPERATIONS.md",
  ],
  [
    "Migrations",
    "Host-owned PostgreSQL upgrade sequence",
    "docs/MIGRATIONS.md",
  ],
] as const;

const repository = "https://github.com/chddaniel/filepack/blob/main/";

export default function Home() {
  return (
    <main className={styles.page}>
      <header className={styles.hero}>
        <p className={styles.eyebrow}>Filepack documentation</p>
        <h1>Uploads that stay in your application.</h1>
        <p>
          Define server policy once. Upload directly to storage. Keep stable,
          private file records in your database.
        </p>
        <div className={styles.links}>
          <a href="https://github.com/chddaniel/filepack">View repository</a>
          <a href={`${repository}README.md`}>Start with Filepack</a>
        </div>
      </header>

      <section aria-labelledby="guides">
        <h2 id="guides">Guides</h2>
        <div className={styles.grid}>
          {guides.map(([name, description, path]) => (
            <a className={styles.card} href={`${repository}${path}`} key={path}>
              <strong>{name}</strong>
              <span>{description}</span>
            </a>
          ))}
        </div>
      </section>

      <section className={styles.boundary} aria-labelledby="boundary">
        <h2 id="boundary">v0 boundary</h2>
        <p>
          Six public packages provide core lifecycle, a headless browser client,
          record adapters, and object-storage adapters. Filepack does not
          publish UI, framework, or Chatpack integration packages in v0.
        </p>
      </section>
    </main>
  );
}
