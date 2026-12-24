import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cropPath, syncPeriod } from "../src/archive/collector.ts";
import { verifyArchive } from "../src/archive/verify.ts";
import { addDays } from "../src/dates.ts";
import { measureCoverage } from "../src/processing/png.ts";
import { acquireLock } from "../src/storage/lock.ts";
import {
  createArchive,
  type Handler,
  image,
  JUNE,
  NOW,
  page,
  png,
  stacItem,
} from "./helpers/fixtures.ts";

const isSearch = (url: URL) => url.pathname.endsWith("/search");

/** Two scenes from one overpass, on adjacent tiles. */
const provider: Handler = (url) =>
  isSearch(url)
    ? page([stacItem("TILE_A"), stacItem("TILE_B")])
    : image(png(200));

type Run = ReturnType<ReturnType<typeof createArchive>["run"]>;

async function collect({ collector, target }: Run) {
  await collector.discover(target, [JUNE], "backfill");
  await collector.download(target, JUNE);
  return collector.summary;
}

test("archives each tile, and a repeated run downloads nothing", async (t) => {
  const archive = createArchive(t);
  const first = await collect(archive.run(provider));
  assert.equal(first.downloaded, 2);
  assert.equal(first.newItems, 2);

  const run = archive.run(provider);
  const second = await collect(run);
  assert.deepEqual(
    [second.downloaded, second.newItems, second.existing],
    [0, 0, 2],
  );
  assert.ok(run.requests.every(isSearch));
  const [stats] = archive.store.stats("example");
  assert.equal(stats?.["complete"], 2);
  assert.equal(stats?.["overpasses"], 1);
  assert.deepEqual(
    verifyArchive(archive.store, archive.files, "example", false),
    { ok: 2, missing: [], corrupt: [], unknown: [] },
  );
});

test("the crop request uses the grid of the area", async (t) => {
  const archive = createArchive(t);
  const { target } = archive.run(provider);
  const { url } = target.provider.cropRequest("TILE_A", archive.aoi);
  assert.ok(
    url.pathname.endsWith(`/${archive.aoi.bounds.join(",")}/200x200.png`),
  );
  assert.equal(url.searchParams.get("coord_crs"), "EPSG:32630");
  assert.equal(url.searchParams.get("dst_crs"), "EPSG:32630");
  assert.equal(url.searchParams.get("item"), "TILE_A");
});

test("overlapping windows store an item once", async (t) => {
  const archive = createArchive(t);
  const { collector, target } = archive.run(provider);
  await collector.discover(target, [JUNE, JUNE], "backfill");
  assert.equal(collector.summary.newItems, 2);
  assert.equal(archive.store.jobs(archive.aoi, target.provider).length, 2);
});

test("a temporary error gets a retry time and succeeds later", async (t) => {
  const archive = createArchive(t);
  const broken: Handler = (url, init) =>
    url.searchParams.get("item") === "TILE_A"
      ? new Response("", { status: 503 })
      : provider(url, init);
  const first = await collect(archive.run(broken));
  assert.deepEqual([first.downloaded, first.failed], [1, 1]);

  // Not due yet.
  const early = await collect(archive.run(provider));
  assert.deepEqual([early.downloaded, early.failed], [0, 1]);

  archive.clock.now = addDays(NOW, 1);
  const later = await collect(archive.run(provider));
  assert.deepEqual([later.downloaded, later.failed], [1, 0]);
});

test("invalid images never enter the archive", async (t) => {
  const full = png(200);
  const bodies = {
    xml: Buffer.from("<ServiceException/>"),
    "wrong size": png(100),
    truncated: full.subarray(0, full.length - 40),
  };
  for (const [name, bytes] of Object.entries(bodies)) {
    const archive = createArchive(t);
    const summary = await collect(
      archive.run((url, init) =>
        isSearch(url) ? provider(url, init) : image(bytes),
      ),
    );
    assert.equal(summary.failed, 2, name);
    assert.deepEqual(archive.files.list("example"), [], name);
  }
});

test("separates partial scenes from scenes without data", async (t) => {
  const archive = createArchive(t);
  const summary = await collect(
    archive.run((url, init) => {
      if (isSearch(url)) return provider(url, init);
      const empty = url.searchParams.get("item") === "TILE_A";
      return image(png(200, empty ? 40_000 : 10_000));
    }),
  );
  assert.deepEqual([summary.downloaded, summary.unavailable], [1, 1]);
  assert.equal(archive.store.stats("example")[0]?.["partial"], 1);
  assert.equal(measureCoverage(png(200, 10_000), 200), 0.75);
});

test("a failed search is recorded, keeps its first page, and can be repeated", async (t) => {
  const archive = createArchive(t);
  const run = archive.run((url) =>
    url.searchParams.has("token")
      ? new Response("", { status: 500 })
      : page([stacItem("TILE_A")], { href: "?token=2" }),
  );
  await run.collector.discover(run.target, [JUNE], "sync");
  assert.equal(run.collector.summary.failedSearches, 1);
  assert.equal(run.collector.summary.newItems, 1);
  const failed = archive.store.failedWindows(archive.aoi, run.target.provider);
  assert.deepEqual(failed, [JUNE]);

  const retry = archive.run(provider);
  await retry.collector.discover(retry.target, failed, "retry");
  assert.equal(retry.collector.summary.newItems, 1);
  assert.deepEqual(
    archive.store.failedWindows(archive.aoi, retry.target.provider),
    [],
  );
});

test("continues after an interruption at any point", async (t) => {
  const archive = createArchive(t);
  const { collector, target } = archive.run(provider);
  await collector.discover(target, [JUNE], "backfill");
  // Killed after the rename, but before the database update.
  const [job] = archive.store.jobs(archive.aoi, target.provider);
  assert.ok(job);
  archive.files.write(cropPath(target, job), Buffer.from("old"));
  // Killed during a write.
  const temporary = join(archive.dataDir, "tmp");
  writeFileSync(join(temporary, "x.part"), "partial");

  archive.files.prepare();
  assert.deepEqual(readdirSync(temporary), []);
  assert.equal((await collect(archive.run(provider))).downloaded, 2);
  const result = verifyArchive(archive.store, archive.files, "example", false);
  assert.equal(result.ok, 2);
});

test("finds damaged files, repairs them, and reports unknown files", async (t) => {
  const archive = createArchive(t);
  await collect(archive.run(provider));
  const [path] = archive.files.list("example");
  assert.ok(path);
  writeFileSync(join(archive.dataDir, path), "damaged");
  writeFileSync(join(archive.dataDir, "images/example/other.png"), "x");
  const result = verifyArchive(archive.store, archive.files, "example", true);
  assert.deepEqual(result.corrupt, [path]);
  assert.deepEqual(result.unknown, ["images/example/other.png"]);
  assert.equal((await collect(archive.run(provider))).downloaded, 1);
});

test("a forced download that fails keeps the good crop", async (t) => {
  const archive = createArchive(t);
  await collect(archive.run(provider));
  const [path] = archive.files.list("example");
  assert.ok(path);
  const before = readFileSync(join(archive.dataDir, path));
  const forced = await collect(
    archive.run(
      (url, init) =>
        isSearch(url) ? provider(url, init) : new Response("", { status: 500 }),
      { force: true },
    ),
  );
  assert.equal(forced.failed, 2);
  assert.deepEqual(readFileSync(join(archive.dataDir, path)), before);
  assert.equal(archive.store.stats("example")[0]?.["complete"], 2);
});

test("the limit leaves the other crops pending", async (t) => {
  const archive = createArchive(t);
  const summary = await collect(archive.run(provider, { limit: 1 }));
  assert.deepEqual([summary.downloaded, summary.pending], [1, 1]);
  assert.equal((await collect(archive.run(provider))).downloaded, 1);
});

test("stops the downloads when the provider is not available", async (t) => {
  const archive = createArchive(t);
  const items = Array.from({ length: 12 }, (_, index) => stacItem(`S${index}`));
  const summary = await collect(
    archive.run(
      (url) =>
        isSearch(url) ? page(items) : new Response("", { status: 403 }),
      { concurrency: 1 },
    ),
  );
  assert.deepEqual([summary.failed, summary.pending], [5, 7]);
});

test("only one writer can use an archive", (t) => {
  const { dataDir } = createArchive(t);
  const release = acquireLock(dataDir);
  assert.throws(() => acquireLock(dataDir), /Another process/);
  release();
  acquireLock(dataDir)();
  assert.ok(existsSync(join(dataDir, "lock.sqlite")));
});

test("sync goes back to the previous sync after a long interruption", () => {
  const days = (count: number) => addDays(NOW, -count);
  assert.deepEqual(syncPeriod(NOW, 30, undefined).start, days(30));
  assert.deepEqual(syncPeriod(NOW, 30, days(3)).start, days(30));
  assert.deepEqual(syncPeriod(NOW, 30, days(90)).start, days(90));
});
