import type { ImageFiles } from "../storage/files.ts";
import type { Store } from "../storage/store.ts";

export interface VerifyResult {
  ok: number;
  missing: string[];
  corrupt: string[];
  /** Files that have no completed job in the database. */
  unknown: string[];
}

/** Compares the image files with the database. With `repair`, damaged crops go back in the queue. */
export function verifyArchive(
  store: Store,
  files: ImageFiles,
  location: string,
  repair: boolean,
): VerifyResult {
  const result: VerifyResult = { ok: 0, missing: [], corrupt: [], unknown: [] };
  const known = new Set<string>();
  for (const job of store.completedJobs(location)) {
    const path = job.path ?? "";
    known.add(path);
    const state = files.check(path, job.sha256 ?? "");
    if (state === "ok") {
      result.ok += 1;
      continue;
    }
    result[state].push(path);
    if (repair) store.resetJob(job.id, `The file is ${state}`);
  }
  result.unknown = files.list(location).filter((path) => !known.has(path));
  return result;
}
