#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Collector, syncPeriod, type Target } from "./archive/collector.ts";
import { verifyArchive } from "./archive/verify.ts";
import {
  type LocationConfig,
  loadLocations,
  loadSources,
  type SourceConfig,
} from "./config.ts";
import { addDays, monthlyWindows, type Period, parseDay } from "./dates.ts";
import { errorMessage, UsageError } from "./errors.ts";
import { createAoi } from "./geo/grid.ts";
import { HttpClient } from "./network/http.ts";
import { createProvider } from "./providers/index.ts";
import { ImageFiles } from "./storage/files.ts";
import { acquireLock } from "./storage/lock.ts";
import { Store } from "./storage/store.ts";

const ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_BACKFILL_LIMIT = 10;

const HELP = `Satellite archive: collects satellite imagery of your locations.

Usage: npm run archive -- <command> --location <name> [options]

Commands:
  backfill   Search a historical period and download its crops.
  sync       Search the recent period and download new crops.
  retry      Repeat failed searches and download all crops that are due.
  stats      Show the contents of the archive.
  verify     Compare the files with the checksums in the database.

Options for all commands:
  --location <name>     A location from the configuration file. Required.
  --config <file>       Locations file. Default: config/locations.local.toml
  --sources <file>      Sources file. Default: config/sources.toml
  --data-dir <dir>      Archive directory. Default: data
  --help                Show this text.

Options for backfill, sync, and retry:
  --source <names>      Sources to use, separated by commas. Default: all enabled.
  --aoi <km>            Areas to use, separated by commas. Default: all configured.
  --concurrency <n>     Parallel downloads, 1 to 8. Default: 2
  --limit <n|all>       Maximum downloads in this run. Default: ${DEFAULT_BACKFILL_LIMIT} for backfill, all for others.
  --force               Download again, also when a crop is complete or unavailable.

Options for backfill and sync:
  --dry-run             Search and report only. Write nothing.
  --discovery-only      Store the metadata, but do not download crops.

Options for one command:
  --since <date>        backfill: first UTC day, YYYY-MM-DD. Required.
  --until <date>        backfill: last UTC day, which is included. Default: today.
  --lookback-days <n>   sync: days to search. Default: 30. After a longer
                        interruption, sync starts where the previous sync stopped.
  --repair              verify: put missing and damaged crops back in the queue.

Exit codes: 0 success, 1 failed work or a damaged archive, 2 wrong usage.`;

const OPTIONS = {
  location: { type: "string" },
  config: { type: "string" },
  sources: { type: "string" },
  "data-dir": { type: "string" },
  source: { type: "string" },
  aoi: { type: "string" },
  concurrency: { type: "string" },
  limit: { type: "string" },
  force: { type: "boolean" },
  "dry-run": { type: "boolean" },
  "discovery-only": { type: "boolean" },
  since: { type: "string" },
  until: { type: "string" },
  "lookback-days": { type: "string" },
  repair: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

type OptionName = keyof typeof OPTIONS;

const COMMON: OptionName[] = [
  "location",
  "config",
  "sources",
  "data-dir",
  "help",
];
const DOWNLOAD: OptionName[] = [
  ...COMMON,
  "source",
  "aoi",
  "concurrency",
  "limit",
  "force",
];
const COMMANDS: Record<string, OptionName[]> = {
  backfill: [...DOWNLOAD, "dry-run", "discovery-only", "since", "until"],
  sync: [...DOWNLOAD, "dry-run", "discovery-only", "lookback-days"],
  retry: DOWNLOAD,
  stats: COMMON,
  verify: [...COMMON, "repair"],
};

function readArguments(args: string[]) {
  try {
    return parseArgs({ args, options: OPTIONS, allowPositionals: true });
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
}

type Values = ReturnType<typeof readArguments>["values"];

function wholeNumber(
  value: string | undefined,
  option: string,
  fallback: number,
  maximum: number,
): number {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < 1 || number > maximum) {
    throw new UsageError(`${option}: use a whole number from 1 to ${maximum}`);
  }
  return number;
}

function list(value: string): string[] {
  return value.split(",").map((part) => part.trim());
}

function selectSources(
  sources: SourceConfig[],
  names?: string,
): SourceConfig[] {
  if (names === undefined) {
    const enabled = sources.filter(({ enabled }) => enabled);
    if (enabled.length === 0) throw new UsageError("No source is enabled");
    return enabled;
  }
  return list(names).map((name) => {
    const source = sources.find((entry) => entry.name === name);
    if (!source) throw new UsageError(`--source: unknown source "${name}"`);
    return source;
  });
}

function selectAreas(location: LocationConfig, sizes?: string): number[] {
  if (sizes === undefined) return location.areas_km;
  return list(sizes).map((size) => {
    const area = Number(size);
    if (!location.areas_km.includes(area)) {
      throw new UsageError(
        `--aoi: "${size}" is not configured. Available: ${location.areas_km.join(", ")}`,
      );
    }
    return area;
  });
}

function createTargets(
  values: Values,
  location: LocationConfig,
  http: HttpClient,
): Target[] {
  const path = values.sources ?? join(ROOT, "config/sources.toml");
  const areas = selectAreas(location, values.aoi);
  return selectSources(loadSources(path), values.source).flatMap((source) => {
    const provider = createProvider(http, source);
    return areas.map((sizeKm) => ({
      provider,
      aoi: createAoi(
        location,
        sizeKm,
        provider.nativeGsdM,
        source.max_render_px,
      ),
    }));
  });
}

function backfillPeriod(values: Values, now: Date): Period {
  if (!values.since) throw new UsageError("backfill: --since is required");
  const start = parseDay(values.since, "--since");
  const end = values.until
    ? addDays(parseDay(values.until, "--until"), 1)
    : now;
  if (start >= end || start >= now) {
    throw new UsageError("--since must be before --until and before now");
  }
  return { start, end: end < now ? end : now };
}

function printPairs(entries: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(entries)) {
    const label = name.replace(/([A-Z])/g, " $1").toLowerCase();
    console.log(`  ${label.padEnd(16)} ${value ?? "unknown"}`);
  }
}

async function dryRun(
  targets: Target[],
  periodOf: (target: Target) => Period,
  store: Store | undefined,
): Promise<void> {
  for (const target of targets) {
    const seen = new Set<string>();
    for (const window of monthlyWindows(periodOf(target))) {
      for await (const items of target.provider.discover(target.aoi, window)) {
        for (const item of items) {
          if (seen.has(item.itemId)) continue;
          seen.add(item.itemId);
          const state = store?.hasItem(item) ? "known" : "new  ";
          const cloud = item.cloudPercent?.toFixed(0) ?? "?";
          console.log(
            `${state}    ${item.itemId} (${target.aoi.sizeKm} km), ${cloud}% cloud in scene`,
          );
        }
      }
    }
    console.log(`${seen.size} items for ${target.aoi.sizeKm} km`);
  }
  console.log("Dry run: nothing was written.");
}

async function collect(
  command: string,
  values: Values,
  location: LocationConfig,
  dataDir: string,
): Promise<number> {
  if (values["dry-run"] && values["discovery-only"]) {
    throw new UsageError("Use --dry-run or --discovery-only, not both");
  }
  const now = new Date();
  const http = new HttpClient();
  const targets = createTargets(values, location, http);
  const concurrency = wholeNumber(values.concurrency, "--concurrency", 2, 8);
  const lookback = wholeNumber(
    values["lookback-days"],
    "--lookback-days",
    30,
    36_500,
  );
  const defaultLimit =
    command === "backfill" ? DEFAULT_BACKFILL_LIMIT : Infinity;
  const limit =
    values.limit === "all"
      ? Infinity
      : wholeNumber(values.limit, "--limit", defaultLimit, 1_000_000);
  const fixedPeriod =
    command === "backfill" ? backfillPeriod(values, now) : undefined;
  const periodOf =
    (store: Store | undefined) =>
    ({ aoi, provider }: Target): Period =>
      fixedPeriod ??
      syncPeriod(now, lookback, store?.syncedUntil(aoi, provider));
  const database = join(dataDir, "archive.sqlite");

  if (values["dry-run"]) {
    const store = existsSync(database)
      ? new Store(database, { readOnly: true })
      : undefined;
    try {
      await dryRun(targets, periodOf(store), store);
    } finally {
      store?.close();
    }
    return 0;
  }

  const release = acquireLock(dataDir);
  try {
    const store = new Store(database);
    try {
      const files = new ImageFiles(dataDir);
      files.prepare();
      store.saveLocation(
        location,
        targets.map(({ aoi }) => aoi),
      );
      const collector = new Collector({
        store,
        files,
        http,
        concurrency,
        limit,
        force: values.force ?? false,
        log: console.log,
        now: () => new Date(),
      });
      const run = store.startRun(command, location.name);
      let ok = false;
      try {
        for (const target of targets) {
          const { aoi, provider } = target;
          const period =
            command === "retry" ? undefined : periodOf(store)(target);
          const repeated =
            command === "backfill" ? [] : store.failedWindows(aoi, provider);
          const windows = period ? monthlyWindows(period) : [];
          await collector.discover(target, [...repeated, ...windows], command);
          if (!values["discovery-only"]) {
            await collector.download(target, period);
          }
        }
        const { failed, failedSearches } = collector.summary;
        ok = failed === 0 && failedSearches === 0;
      } finally {
        store.finishRun(run, ok ? "complete" : "failed", collector.summary);
      }
      console.log(
        `\n${command}: ${ok ? "complete" : "completed with failures"}`,
      );
      printPairs({ ...collector.summary });
      if (collector.summary.pending > 0) {
        console.log(
          "Some crops are pending. Run the command again, or use --limit all.",
        );
      }
      return ok ? 0 : 1;
    } finally {
      store.close();
    }
  } finally {
    release();
  }
}

function openDatabase(dataDir: string): string {
  const database = join(dataDir, "archive.sqlite");
  if (!existsSync(database)) {
    throw new UsageError(
      `There is no archive in ${dataDir}. Run a sync first.`,
    );
  }
  return database;
}

function stats(location: string, dataDir: string): number {
  const store = new Store(openDatabase(dataDir), { readOnly: true });
  try {
    const rows = store.stats(location);
    if (rows.length === 0) console.log(`No data for ${location}`);
    for (const { area, ...values } of rows) {
      console.log(`${location}, area ${area}`);
      printPairs(values);
    }
    return 0;
  } finally {
    store.close();
  }
}

function verify(location: string, dataDir: string, repair: boolean): number {
  const database = openDatabase(dataDir);
  const release = acquireLock(dataDir);
  try {
    const store = new Store(database);
    try {
      const files = new ImageFiles(dataDir);
      const result = verifyArchive(store, files, location, repair);
      for (const kind of ["missing", "corrupt", "unknown"] as const) {
        for (const path of result[kind]) {
          console.log(`${kind.padEnd(8)} ${path}`);
        }
      }
      const damaged = result.missing.length + result.corrupt.length;
      printPairs({
        ok: result.ok,
        missing: result.missing.length,
        corrupt: result.corrupt.length,
        unknown: result.unknown.length,
      });
      if (repair && damaged > 0) {
        console.log(
          "The damaged crops are pending. Run retry to download them.",
        );
      }
      return damaged + result.unknown.length > 0 ? 1 : 0;
    } finally {
      store.close();
    }
  } finally {
    release();
  }
}

async function main(args: string[]): Promise<number> {
  const { values, positionals } = readArguments(args);
  const [command, ...extra] = positionals;
  if (values.help || (command === undefined && args.length === 0)) {
    console.log(HELP);
    return 0;
  }
  const permitted = command === undefined ? undefined : COMMANDS[command];
  if (command === undefined || !permitted || extra.length > 0) {
    throw new UsageError(
      `Give one command: ${Object.keys(COMMANDS).join(", ")}`,
    );
  }
  for (const name of Object.keys(values) as OptionName[]) {
    if (!permitted.includes(name)) {
      throw new UsageError(`${command}: --${name} is not available`);
    }
  }
  if (!values.location) throw new UsageError("--location is required");

  const path = values.config ?? join(ROOT, "config/locations.local.toml");
  const location = loadLocations(path).find(
    ({ name }) => name === values.location,
  );
  if (!location) {
    throw new UsageError(`--location: unknown location "${values.location}"`);
  }
  const dataDir = resolve(values["data-dir"] ?? join(ROOT, "data"));
  if (command === "stats") return stats(location.name, dataDir);
  if (command === "verify") {
    return verify(location.name, dataDir, values.repair ?? false);
  }
  return collect(command, values, location, dataDir);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`Error: ${errorMessage(error)}`);
  if (error instanceof UsageError) {
    console.error("Use --help for the available commands and options.");
  }
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
