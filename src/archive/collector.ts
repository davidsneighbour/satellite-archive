import { addDays, type Period } from "../dates.ts";
import {
  errorMessage,
  HttpError,
  IncompleteDiscoveryError,
  InvalidResponseError,
} from "../errors.ts";
import type { Aoi } from "../geo/grid.ts";
import type { HttpClient } from "../network/http.ts";
import { measureCoverage } from "../processing/png.ts";
import type { ImageryProvider } from "../providers/types.ts";
import { type ImageFiles, sha256 } from "../storage/files.ts";
import type { CropJob, Store } from "../storage/store.ts";

export interface Summary {
  /** Catalogue items in the searched windows, counted once for each area. */
  discovered: number;
  newItems: number;
  /** Crops that were already in the archive, with a correct checksum. */
  existing: number;
  downloaded: number;
  /** Crops that this run did not download. */
  pending: number;
  failed: number;
  unavailable: number;
  failedSearches: number;
}

export interface Target {
  aoi: Aoi;
  provider: ImageryProvider;
}

export interface CollectorOptions {
  store: Store;
  files: ImageFiles;
  http: HttpClient;
  log: (line: string) => void;
  now: () => Date;
  concurrency: number;
  /** The maximum number of downloads in this run. */
  limit: number;
  force: boolean;
}

/** After this many consecutive temporary failures, the run stops, because the provider is probably not available. */
const MAX_CONSECUTIVE_FAILURES = 5;
const FIRST_RETRY_MS = 15 * 60_000;
const MAX_RETRY_MS = 7 * 86_400_000;

export function emptySummary(): Summary {
  return {
    discovered: 0,
    newItems: 0,
    existing: 0,
    downloaded: 0,
    pending: 0,
    failed: 0,
    unavailable: 0,
    failedSearches: 0,
  };
}

export function cropPath(target: Target, job: CropJob): string {
  const { aoi, provider } = target;
  const platform = (job.platform ?? "unknown").replace(/[^A-Za-z0-9-]/g, "-");
  const year = job.datetime.slice(0, 4);
  const month = job.datetime.slice(5, 7);
  return `images/${aoi.location}/${provider.id}/${platform}/${year}/${month}/${job.itemId}/${aoi.id}-${provider.recipe.id}.png`;
}

export class Collector {
  readonly summary = emptySummary();
  readonly #options: CollectorOptions;
  /** Downloads that started in this run. Failed attempts also count for the limit. */
  #started = 0;
  #consecutiveFailures = 0;

  constructor(options: CollectorOptions) {
    this.#options = options;
  }

  /** Searches each window. A window that fails is recorded, and the others continue. */
  async discover(
    { aoi, provider }: Target,
    windows: Period[],
    command: string,
  ): Promise<void> {
    const { store, log } = this.#options;
    for (const window of windows) {
      const label = `${aoi.sizeKm} km, ${window.start.toISOString().slice(0, 10)} to ${window.end.toISOString().slice(0, 10)}`;
      const ids = new Set<string>();
      let error: string | null = null;
      try {
        for await (const items of provider.discover(aoi, window)) {
          this.summary.newItems += store.saveItems(items, aoi, provider);
          for (const { itemId } of items) ids.add(itemId);
        }
      } catch (cause) {
        if (
          !(cause instanceof HttpError) &&
          !(cause instanceof InvalidResponseError) &&
          !(cause instanceof IncompleteDiscoveryError)
        ) {
          throw cause;
        }
        error = errorMessage(cause);
        this.summary.failedSearches += 1;
      }
      this.summary.discovered += ids.size;
      store.saveWindow(aoi, provider, {
        ...window,
        command,
        status: error === null ? "complete" : "failed",
        items: ids.size,
        error,
      });
      log(
        error === null
          ? `search   ${label}: ${ids.size} items`
          : `FAILED   search ${label}: ${error}`,
      );
    }
  }

  /** Downloads the crops that are due. Without a period, it considers all known scenes. */
  async download(target: Target, period?: Period): Promise<void> {
    const { store } = this.#options;
    const queue = store
      .jobs(target.aoi, target.provider, period)
      .filter((job) => this.#isDue(job));
    const worker = async (): Promise<void> => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        if (!this.#mayDownload()) {
          this.summary.pending += 1;
          continue;
        }
        await this.#downloadJob(target, job);
      }
    };
    await Promise.all(
      Array.from({ length: this.#options.concurrency }, worker),
    );
  }

  #mayDownload(): boolean {
    if (this.#started >= this.#options.limit) return false;
    return this.#consecutiveFailures < MAX_CONSECUTIVE_FAILURES;
  }

  #isDue(job: CropJob): boolean {
    const { store, files, force, now } = this.#options;
    if (force || job.status === "pending") return true;
    if (job.status === "complete") {
      const state =
        job.path && job.sha256 ? files.check(job.path, job.sha256) : "missing";
      if (state === "ok") {
        this.summary.existing += 1;
        return false;
      }
      store.resetJob(job.id, `The file is ${state}`);
      return true;
    }
    if (job.status === "unavailable") {
      this.summary.unavailable += 1;
      return false;
    }
    if (job.nextRetryAt !== null && new Date(job.nextRetryAt) <= now()) {
      return true;
    }
    this.summary.failed += 1;
    return false;
  }

  async #downloadJob(target: Target, job: CropJob): Promise<void> {
    const { store, files, http, log, now } = this.#options;
    const { aoi, provider } = target;
    const label = `${job.itemId} (${aoi.sizeKm} km)`;
    this.#started += 1;
    const started = performance.now();
    try {
      const { bytes } = await http.request(
        provider.cropRequest(job.itemId, aoi),
      );
      const downloadMs = Math.round(performance.now() - started);
      const coverage = measureCoverage(bytes, aoi.sizePx);
      this.#consecutiveFailures = 0;
      if (coverage === 0) {
        this.#fail(
          job,
          "unavailable",
          "The scene has no data in this area",
          null,
        );
        log(`no data  ${label}`);
        return;
      }
      const path = cropPath(target, job);
      files.write(path, bytes);
      store.completeJob(job.id, {
        path,
        mediaType: provider.recipe.mediaType,
        bytes: bytes.length,
        sha256: sha256(bytes),
        coverage,
        downloadMs,
      });
      this.summary.downloaded += 1;
      const percent = Math.floor(coverage * 1000) / 10;
      log(
        `saved    ${label}: ${(bytes.length / 1000).toFixed(0)} kB, ${percent}% coverage, ${(downloadMs / 1000).toFixed(1)} s`,
      );
    } catch (error) {
      const message = errorMessage(error);
      if (
        !(error instanceof HttpError) &&
        !(error instanceof InvalidResponseError)
      ) {
        // For example a full disk. This is not a problem of the job.
        throw error;
      }
      const failure = error instanceof HttpError ? error : undefined;
      if (failure?.status === 404 || failure?.status === 410) {
        this.#consecutiveFailures = 0;
        this.#fail(job, "unavailable", message, null);
      } else {
        this.#consecutiveFailures += 1;
        const wait = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** job.attempts);
        const retry = new Date(now().getTime() + wait);
        const permitted = failure?.retryAt;
        this.#fail(
          job,
          "failed",
          message,
          permitted && permitted > retry ? permitted : retry,
        );
      }
      log(`FAILED   ${label}: ${message}`);
    }
  }

  #fail(
    job: CropJob,
    status: "failed" | "unavailable",
    message: string,
    retryAt: Date | null,
  ): void {
    const { store, files } = this.#options;
    this.summary[status] += 1;
    // A forced download that fails must not discard a good crop.
    const intact =
      job.status === "complete" &&
      job.path !== null &&
      job.sha256 !== null &&
      files.check(job.path, job.sha256) === "ok";
    if (!intact) store.failJob(job.id, status, message, retryAt);
  }
}

/** The period for a sync: the lookback, extended to the end of the previous sync after a long interruption. */
export function syncPeriod(
  now: Date,
  lookbackDays: number,
  syncedUntil: Date | undefined,
): Period {
  const lookback = addDays(now, -lookbackDays);
  const start = syncedUntil && syncedUntil < lookback ? syncedUntil : lookback;
  return { start, end: now };
}
