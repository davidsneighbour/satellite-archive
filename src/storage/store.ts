import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import type { LocationConfig } from "../config.ts";
import type { Period } from "../dates.ts";
import type { Aoi } from "../geo/grid.ts";
import { GRID_VERSION } from "../geo/grid.ts";
import type { ImageryProvider, SourceItem } from "../providers/types.ts";

/** Very dark pixels, for example in cloud shadows, can also have the no-data value. They do not make a crop partial. */
const PARTIAL_BELOW = 0.999;

/** Each entry upgrades the schema by one version. Never change an entry after its release: add a new one. */
const MIGRATIONS = [
  `
  CREATE TABLE locations (
    name TEXT PRIMARY KEY,
    latitude REAL NOT NULL,
    longitude REAL NOT NULL,
    timezone TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE aois (
    id TEXT PRIMARY KEY,
    location TEXT NOT NULL REFERENCES locations (name),
    size_km REAL NOT NULL,
    grid_version INTEGER NOT NULL,
    epsg INTEGER NOT NULL,
    west REAL NOT NULL,
    south REAL NOT NULL,
    east REAL NOT NULL,
    north REAL NOT NULL,
    centre_latitude REAL NOT NULL,
    centre_longitude REAL NOT NULL,
    native_gsd_m REAL NOT NULL,
    pixel_size_m REAL NOT NULL,
    width_px INTEGER NOT NULL,
    height_px INTEGER NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE source_items (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    collection TEXT NOT NULL,
    item_id TEXT NOT NULL,
    platform TEXT,
    sensor TEXT,
    group_key TEXT,
    datetime TEXT NOT NULL,
    published_at TEXT,
    processed_at TEXT,
    processing_version TEXT,
    cloud_percent REAL,
    native_gsd_m REAL NOT NULL,
    source_url TEXT,
    footprint_json TEXT NOT NULL,
    item_json TEXT NOT NULL,
    licence TEXT NOT NULL,
    licence_url TEXT NOT NULL,
    attribution TEXT NOT NULL,
    discovered_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (provider, collection, item_id)
  ) STRICT;
  CREATE INDEX source_items_datetime ON source_items (datetime);
  CREATE INDEX source_items_group ON source_items (group_key);

  CREATE TABLE crop_jobs (
    id INTEGER PRIMARY KEY,
    source_item_id INTEGER NOT NULL REFERENCES source_items (id),
    aoi_id TEXT NOT NULL REFERENCES aois (id),
    recipe TEXT NOT NULL,
    recipe_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'complete', 'failed', 'unavailable')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_retry_at TEXT,
    path TEXT UNIQUE,
    media_type TEXT,
    bytes INTEGER,
    sha256 TEXT,
    coverage REAL,
    download_ms INTEGER,
    created_at TEXT NOT NULL,
    downloaded_at TEXT,
    UNIQUE (source_item_id, aoi_id, recipe)
  ) STRICT;
  CREATE INDEX crop_jobs_aoi_status ON crop_jobs (aoi_id, status);

  CREATE TABLE discovery_windows (
    aoi_id TEXT NOT NULL REFERENCES aois (id),
    provider TEXT NOT NULL,
    collection TEXT NOT NULL,
    window_start TEXT NOT NULL,
    window_end TEXT NOT NULL,
    command TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('complete', 'failed')),
    items INTEGER NOT NULL,
    last_error TEXT,
    searched_at TEXT NOT NULL,
    PRIMARY KEY (aoi_id, provider, collection, window_start, window_end)
  ) STRICT;

  CREATE TABLE sync_runs (
    id INTEGER PRIMARY KEY,
    command TEXT NOT NULL,
    location TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'failed', 'interrupted')),
    summary_json TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT
  ) STRICT;
  `,
];

export type JobStatus = "pending" | "complete" | "failed" | "unavailable";

export interface CropJob {
  id: number;
  itemId: string;
  provider: string;
  platform: string | null;
  datetime: string;
  aoiId: string;
  recipe: string;
  status: JobStatus;
  attempts: number;
  nextRetryAt: string | null;
  path: string | null;
  sha256: string | null;
}

export interface CompletedCrop {
  path: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  coverage: number;
  downloadMs: number;
}

export interface WindowResult extends Period {
  command: string;
  status: "complete" | "failed";
  items: number;
  error: string | null;
}

type Row = Record<string, SQLOutputValue>;

function job(row: Row): CropJob {
  return {
    id: Number(row["id"]),
    itemId: String(row["item_id"]),
    provider: String(row["provider"]),
    platform: row["platform"] as string | null,
    datetime: String(row["datetime"]),
    aoiId: String(row["aoi_id"]),
    recipe: String(row["recipe"]),
    status: row["status"] as JobStatus,
    attempts: Number(row["attempts"]),
    nextRetryAt: row["next_retry_at"] as string | null,
    path: row["path"] as string | null,
    sha256: row["sha256"] as string | null,
  };
}

const JOB_QUERY = `
  SELECT j.*, i.item_id, i.provider, i.platform, i.datetime
  FROM crop_jobs j
  JOIN source_items i ON i.id = j.source_item_id
  JOIN aois a ON a.id = j.aoi_id`;

export class Store {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;

  constructor(
    path: string,
    options: { now?: () => Date; readOnly?: boolean } = {},
  ) {
    this.#db = new DatabaseSync(path, {
      readOnly: options.readOnly ?? false,
      timeout: 5_000,
    });
    this.#now = options.now ?? (() => new Date());
    this.#migrate(options.readOnly ?? false);
  }

  close(): void {
    this.#db.close();
  }

  #migrate(readOnly: boolean): void {
    const row = this.#db.prepare("PRAGMA user_version").get();
    const version = Number(row?.["user_version"]);
    if (version > MIGRATIONS.length) {
      throw new Error("A newer version of this program made the database");
    }
    if (version < MIGRATIONS.length && readOnly) {
      throw new Error("The database schema is old. Run a sync first.");
    }
    MIGRATIONS.slice(version).forEach((sql, index) => {
      this.#transaction(() => {
        this.#db.exec(sql);
        this.#db.exec(`PRAGMA user_version = ${version + index + 1}`);
      });
    });
  }

  #transaction(work: () => void): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }

  saveLocation(location: LocationConfig, aois: Aoi[]): void {
    const now = this.#timestamp();
    this.#transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO locations VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (name) DO UPDATE SET latitude = excluded.latitude, longitude = excluded.longitude,
             timezone = excluded.timezone, updated_at = excluded.updated_at`,
        )
        .run(
          location.name,
          location.latitude,
          location.longitude,
          location.timezone,
          now,
        );
      const insert = this.#db.prepare(
        `INSERT INTO aois VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      );
      for (const aoi of aois) {
        insert.run(
          aoi.id,
          aoi.location,
          aoi.sizeKm,
          GRID_VERSION,
          aoi.epsg,
          ...aoi.bounds,
          aoi.centre.latitude,
          aoi.centre.longitude,
          aoi.nativeGsdM,
          aoi.pixelSizeM,
          aoi.sizePx,
          aoi.sizePx,
          now,
        );
      }
    });
  }

  hasItem(item: SourceItem): boolean {
    return (
      this.#db
        .prepare(
          "SELECT 1 FROM source_items WHERE provider = ? AND collection = ? AND item_id = ?",
        )
        .get(item.provider, item.collection, item.itemId) !== undefined
    );
  }

  /** Stores catalogue items and makes one crop job for each. Returns the number of new items. */
  saveItems(items: SourceItem[], aoi: Aoi, provider: ImageryProvider): number {
    const now = this.#timestamp();
    let added = 0;
    const upsert = this.#db.prepare(
      `INSERT INTO source_items (
         provider, collection, item_id, platform, sensor, group_key, datetime, published_at, processed_at,
         processing_version, cloud_percent, native_gsd_m, source_url, footprint_json, item_json,
         licence, licence_url, attribution, discovered_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (provider, collection, item_id) DO UPDATE SET
         platform = excluded.platform, sensor = excluded.sensor, group_key = excluded.group_key,
         datetime = excluded.datetime, published_at = excluded.published_at,
         processed_at = excluded.processed_at, processing_version = excluded.processing_version,
         cloud_percent = excluded.cloud_percent, source_url = excluded.source_url,
         footprint_json = excluded.footprint_json, item_json = excluded.item_json,
         updated_at = excluded.updated_at
       WHERE item_json <> excluded.item_json`,
    );
    const createJob = this.#db.prepare(
      `INSERT INTO crop_jobs (source_item_id, aoi_id, recipe, recipe_json, created_at)
       SELECT id, ?, ?, ?, ? FROM source_items WHERE provider = ? AND collection = ? AND item_id = ?
       ON CONFLICT (source_item_id, aoi_id, recipe) DO NOTHING`,
    );
    this.#transaction(() => {
      for (const item of items) {
        if (!this.hasItem(item)) added += 1;
        upsert.run(
          item.provider,
          item.collection,
          item.itemId,
          item.platform,
          item.sensor,
          item.groupKey,
          item.datetime,
          item.publishedAt,
          item.processedAt,
          item.processingVersion,
          item.cloudPercent,
          item.nativeGsdM,
          item.sourceUrl,
          JSON.stringify(item.footprint),
          JSON.stringify(item.raw),
          provider.licence.name,
          provider.licence.url,
          provider.licence.attribution,
          now,
          now,
        );
        createJob.run(
          aoi.id,
          provider.recipe.id,
          JSON.stringify(provider.recipe),
          now,
          item.provider,
          item.collection,
          item.itemId,
        );
      }
    });
    return added;
  }

  /** Newest scenes first. */
  jobs(aoi: Aoi, provider: ImageryProvider, period?: Period): CropJob[] {
    return this.#db
      .prepare(
        `${JOB_QUERY}
         WHERE j.aoi_id = ? AND j.recipe = ? AND i.provider = ? AND i.collection = ?
           AND i.datetime >= ? AND i.datetime < ?
         ORDER BY i.datetime DESC, i.item_id`,
      )
      .all(
        aoi.id,
        provider.recipe.id,
        provider.id,
        provider.collection,
        period?.start.toISOString() ?? "",
        period?.end.toISOString() ?? "~",
      )
      .map(job);
  }

  /** All completed jobs of a location, also those of areas that are no longer in the configuration. */
  completedJobs(location: string): CropJob[] {
    return this.#db
      .prepare(
        `${JOB_QUERY} WHERE a.location = ? AND j.status = 'complete' ORDER BY j.path`,
      )
      .all(location)
      .map(job);
  }

  completeJob(id: number, crop: CompletedCrop): void {
    this.#db
      .prepare(
        `UPDATE crop_jobs SET status = 'complete', attempts = attempts + 1, last_error = NULL,
           next_retry_at = NULL, path = ?, media_type = ?, bytes = ?, sha256 = ?, coverage = ?,
           download_ms = ?, downloaded_at = ? WHERE id = ?`,
      )
      .run(
        crop.path,
        crop.mediaType,
        crop.bytes,
        crop.sha256,
        crop.coverage,
        crop.downloadMs,
        this.#timestamp(),
        id,
      );
  }

  /** Records a problem. Without a retry time, only a forced run tries the job again. */
  failJob(
    id: number,
    status: "failed" | "unavailable",
    error: string,
    nextRetryAt: Date | null,
  ): void {
    this.#db
      .prepare(
        `UPDATE crop_jobs SET status = ?, attempts = attempts + 1, last_error = ?, next_retry_at = ? WHERE id = ?`,
      )
      .run(status, error, nextRetryAt?.toISOString() ?? null, id);
  }

  /** Puts a job back in the queue, because its file is missing or damaged. */
  resetJob(id: number, reason: string): void {
    this.#db
      .prepare(
        "UPDATE crop_jobs SET status = 'pending', last_error = ?, next_retry_at = NULL WHERE id = ?",
      )
      .run(reason, id);
  }

  saveWindow(aoi: Aoi, provider: ImageryProvider, result: WindowResult): void {
    const start = result.start.toISOString();
    const end = result.end.toISOString();
    const key = [aoi.id, provider.id, provider.collection] as const;
    this.#transaction(() => {
      if (result.status === "complete") {
        this.#db
          .prepare(
            `DELETE FROM discovery_windows WHERE aoi_id = ? AND provider = ? AND collection = ?
               AND status = 'failed' AND window_start >= ? AND window_end <= ?`,
          )
          .run(...key, start, end);
      }
      this.#db
        .prepare(
          `INSERT INTO discovery_windows VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET command = excluded.command, status = excluded.status,
             items = excluded.items, last_error = excluded.last_error, searched_at = excluded.searched_at`,
        )
        .run(
          ...key,
          start,
          end,
          result.command,
          result.status,
          result.items,
          result.error,
          this.#timestamp(),
        );
    });
  }

  failedWindows(aoi: Aoi, provider: ImageryProvider): Period[] {
    return this.#db
      .prepare(
        `SELECT window_start, window_end FROM discovery_windows
         WHERE aoi_id = ? AND provider = ? AND collection = ? AND status = 'failed' ORDER BY window_start`,
      )
      .all(aoi.id, provider.id, provider.collection)
      .map((row) => ({
        start: new Date(String(row["window_start"])),
        end: new Date(String(row["window_end"])),
      }));
  }

  /** The end of the newest period that a sync searched. Failed windows are recorded separately. */
  syncedUntil(aoi: Aoi, provider: ImageryProvider): Date | undefined {
    const end = this.#db
      .prepare(
        `SELECT max(window_end) AS value FROM discovery_windows
         WHERE aoi_id = ? AND provider = ? AND collection = ? AND command = 'sync'`,
      )
      .get(aoi.id, provider.id, provider.collection)?.["value"];
    return typeof end === "string" ? new Date(end) : undefined;
  }

  startRun(command: string, location: string): number {
    // The caller holds the archive lock, so a run that is still "running" was interrupted.
    this.#db
      .prepare(
        "UPDATE sync_runs SET status = 'interrupted' WHERE status = 'running'",
      )
      .run();
    const { lastInsertRowid } = this.#db
      .prepare(
        "INSERT INTO sync_runs (command, location, status, started_at) VALUES (?, ?, 'running', ?)",
      )
      .run(command, location, this.#timestamp());
    return Number(lastInsertRowid);
  }

  finishRun(id: number, status: "complete" | "failed", summary: unknown): void {
    this.#db
      .prepare(
        "UPDATE sync_runs SET status = ?, summary_json = ?, finished_at = ? WHERE id = ?",
      )
      .run(status, JSON.stringify(summary), this.#timestamp(), id);
  }

  /** One row for each area and grid of a location. */
  stats(location: string): Row[] {
    return this.#db
      .prepare(
        `SELECT a.id AS area, a.pixel_size_m AS pixel_m, a.width_px AS px,
           count(j.id) AS crops,
           count(DISTINCT i.group_key) AS overpasses,
           coalesce(sum(j.status = 'complete'), 0) AS complete,
           coalesce(sum(j.status = 'complete' AND j.coverage < ${PARTIAL_BELOW}), 0) AS partial,
           coalesce(sum(j.status = 'pending'), 0) AS pending,
           coalesce(sum(j.status = 'failed'), 0) AS failed,
           coalesce(sum(j.status = 'unavailable'), 0) AS unavailable,
           round(coalesce(sum(CASE WHEN j.status = 'complete' THEN j.bytes END), 0) / 1e6, 2) AS megabytes,
           round(avg(CASE WHEN j.status = 'complete' THEN j.download_ms END) / 1000.0, 1) AS avg_seconds,
           substr(min(i.datetime), 1, 10) AS first,
           substr(max(i.datetime), 1, 10) AS last,
           (SELECT count(*) FROM discovery_windows w WHERE w.aoi_id = a.id AND w.status = 'failed') AS failed_searches
         FROM aois a
         LEFT JOIN crop_jobs j ON j.aoi_id = a.id
         LEFT JOIN source_items i ON i.id = j.source_item_id
         WHERE a.location = ? GROUP BY a.id ORDER BY a.size_km, a.created_at`,
      )
      .all(location);
  }
}
