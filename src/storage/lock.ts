import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Permits one writer for each data directory. The lock is an open SQLite transaction, so the operating system
 * releases it when the process ends, also after a crash.
 */
export function acquireLock(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const database = new DatabaseSync(join(dataDir, "lock.sqlite"), {
    timeout: 0,
  });
  try {
    database.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    database.close();
    if (error instanceof Error && /locked|busy/i.test(error.message)) {
      throw new Error("Another process uses this archive. Try again later.");
    }
    throw error;
  }
  return () => database.close();
}
