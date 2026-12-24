import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";

export type FileState = "ok" | "missing" | "corrupt";

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The image files below the data directory. All paths are relative to that directory. */
export class ImageFiles {
  readonly #root: string;
  readonly #temporary: string;

  constructor(dataDir: string) {
    this.#root = dataDir;
    this.#temporary = join(dataDir, "tmp");
  }

  /** Removes the remains of an interrupted run. Call this only while you hold the archive lock. */
  prepare(): void {
    rmSync(this.#temporary, { recursive: true, force: true });
    mkdirSync(this.#temporary, { recursive: true });
  }

  /** Writes to a temporary file, then renames it, so that a partial image never has a final name. */
  write(path: string, bytes: Buffer): void {
    const target = join(this.#root, path);
    const temporary = join(
      this.#temporary,
      `${sha256(Buffer.from(path))}.part`,
    );
    mkdirSync(dirname(target), { recursive: true });
    const file = openSync(temporary, "w");
    try {
      writeFileSync(file, bytes);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, target);
  }

  check(path: string, expectedSha256: string): FileState {
    const target = join(this.#root, path);
    if (!existsSync(target)) return "missing";
    return sha256(readFileSync(target)) === expectedSha256 ? "ok" : "corrupt";
  }

  /** Lists the image files of one location. */
  list(location: string): string[] {
    const directory = join(this.#root, "images", location);
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        relative(this.#root, join(entry.parentPath, entry.name))
          .split(sep)
          .join("/"),
      );
  }
}
