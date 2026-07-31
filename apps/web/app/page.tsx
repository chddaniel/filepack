import styles from "./page.module.css";
import { Uploader } from "./uploader";

export default function Home() {
  return (
    <main className={styles.page}>
      <header>
        <p className={styles.eyebrow}>Filepack playground</p>
        <h1>One policy. Any supported storage.</h1>
        <p className={styles.intro}>
          This private workspace runs the headless v0 flow against explicit
          development-only memory records and local disk storage.
        </p>
      </header>

      <section className={styles.flow} aria-label="Upload flow">
        <span>1. authorize</span>
        <span>2. upload bytes</span>
        <span>3. verify</span>
        <span>4. keep stable ID</span>
      </section>

      <Uploader />

      <footer>
        <a href="https://github.com/chddaniel/filepack/blob/main/README.md">
          Open setup guide →
        </a>
      </footer>
    </main>
  );
}
