import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { PNG } from "pngjs";
import {
  Collector,
  type CollectorOptions,
} from "../../src/archive/collector.ts";
import type { LocationConfig, SourceConfig } from "../../src/config.ts";
import { createAoi } from "../../src/geo/grid.ts";
import { HttpClient } from "../../src/network/http.ts";
import { PlanetaryComputerSentinel2 } from "../../src/providers/planetary-computer.ts";
import { ImageFiles } from "../../src/storage/files.ts";
import { Store } from "../../src/storage/store.ts";

/** The Royal Observatory in Greenwich: a public place, not a private location. */
export const LOCATION: LocationConfig = {
  name: "example",
  latitude: 51.4779,
  longitude: -0.0015,
  timezone: "Europe/London",
  areas_km: [2],
};

export const SOURCE: SourceConfig = {
  name: "sentinel-2",
  enabled: true,
  provider: "planetary-computer",
  collection: "sentinel-2-l2a",
  max_render_px: 2048,
  page_size: 100,
};

export const NOW = new Date("2026-07-01T12:00:00.000Z");
export const JUNE = {
  start: new Date("2026-06-01T00:00:00.000Z"),
  end: new Date("2026-07-01T00:00:00.000Z"),
};

export function stacItem(id: string, datetime = "2026-06-10T11:00:00Z") {
  return {
    type: "Feature",
    id,
    collection: "sentinel-2-l2a",
    geometry: { type: "Polygon", coordinates: [] },
    properties: {
      datetime,
      platform: "sentinel-2b",
      instruments: ["msi"],
      "eo:cloud_cover": 99.5,
      "s2:datatake_id": "TAKE_1",
      "s2:processing_baseline": "05.13",
    },
    assets: { visual: { href: "https://example.org/visual.tif" } },
    links: [],
  };
}

export function page(items: unknown[], next?: Record<string, unknown>) {
  const links = next ? [{ rel: "next", ...next }] : [];
  return Response.json({ type: "FeatureCollection", features: items, links });
}

/** An RGBA image. The first `transparent` pixels have no data. */
export function png(size: number, transparent = 0): Buffer {
  const image = new PNG({ width: size, height: size });
  image.data.fill(200);
  for (let index = 0; index < transparent; index += 1) {
    image.data[index * 4 + 3] = 0;
  }
  return PNG.sync.write(image);
}

export function image(bytes: Buffer): Response {
  return new Response(new Uint8Array(bytes), {
    headers: { "content-type": "image/png" },
  });
}

export type Handler = (
  url: URL,
  init: RequestInit,
) => Response | Promise<Response>;

/** An HTTP client that never uses the network. */
export function fakeHttp(handler: Handler) {
  const requests: URL[] = [];
  const sleeps: number[] = [];
  const http = new HttpClient({
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push(url);
      return handler(url, init ?? {});
    },
    sleep: async (milliseconds) => sleeps.push(milliseconds),
    now: () => NOW,
    random: () => 1,
  });
  return { http, requests, sleeps };
}

/** An archive in a temporary directory, with a fake catalogue and renderer. */
export function createArchive(context: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), "satellite-archive-"));
  const files = new ImageFiles(dataDir);
  files.prepare();
  const clock = { now: NOW };
  const now = () => clock.now;
  const store = new Store(join(dataDir, "archive.sqlite"), { now });
  context.after(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const aoi = createAoi(LOCATION, 2, 10, 2048);
  store.saveLocation(LOCATION, [aoi]);

  /** Makes a new collector, as a new run of the program does. */
  function run(handler: Handler, options: Partial<CollectorOptions> = {}) {
    const { http, requests } = fakeHttp(handler);
    const provider = new PlanetaryComputerSentinel2(http, SOURCE);
    const collector = new Collector({
      store,
      files,
      http,
      now,
      log: () => {},
      concurrency: 2,
      limit: Infinity,
      force: false,
      ...options,
    });
    return { collector, target: { aoi, provider }, requests };
  }

  return { dataDir, files, store, aoi, clock, run };
}
