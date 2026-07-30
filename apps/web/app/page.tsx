import styles from "./page.module.css";

const routeCode = `const routes = {
  documents: route({
    accepts: ["application/pdf"],
    maxFileSize: 25 * 1024 * 1024,
    maxFileCount: 3,
  }),
} as const;`;

const clientCode = `const task = client.upload({
  route: "documents",
  files: selectedFiles,
  onProgress: ({ transferredBytes, confirmedBytes }) => {
    renderProgress(transferredBytes, confirmedBytes);
  },
});

const files = await task.result;`;

export default function Home() {
  return (
    <main className={styles.page}>
      <header>
        <p className={styles.eyebrow}>Filepack playground</p>
        <h1>One policy. Any supported storage.</h1>
        <p className={styles.intro}>
          This private workspace shows the headless v0 flow. Connect host auth,
          a record adapter, and local, S3, or R2 object storage.
        </p>
      </header>

      <section className={styles.flow} aria-label="Upload flow">
        <span>1. authorize</span>
        <span>2. upload direct</span>
        <span>3. verify</span>
        <span>4. keep stable ID</span>
      </section>

      <div className={styles.examples}>
        <section>
          <h2>Server route</h2>
          <pre>
            <code>{routeCode}</code>
          </pre>
        </section>
        <section>
          <h2>Browser task</h2>
          <pre>
            <code>{clientCode}</code>
          </pre>
        </section>
      </div>

      <footer>
        <a href="https://github.com/chddaniel/filepack/blob/main/README.md">
          Open setup guide →
        </a>
      </footer>
    </main>
  );
}
