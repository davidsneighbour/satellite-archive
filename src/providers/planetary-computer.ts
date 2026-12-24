import type { SourceConfig } from "../config.ts";
import type { Period } from "../dates.ts";
import { InvalidResponseError } from "../errors.ts";
import { type Aoi, aoiPolygon } from "../geo/grid.ts";
import type { HttpClient, HttpRequest } from "../network/http.ts";
import { type StacItem, searchPages } from "../network/stac.ts";
import type { ImageryProvider, RenderRecipe, SourceItem } from "./types.ts";

const ORIGIN = "https://planetarycomputer.microsoft.com";
const SEARCH_URL = `${ORIGIN}/api/stac/v1/search`;
const RENDER_URL = `${ORIGIN}/api/data/v1/item/bbox`;

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Converts a catalogue time to a fixed-width UTC form, so that times sort as text. */
function utc(value: unknown): string | null {
  const source = text(value);
  if (source === null) return null;
  const date = new Date(source);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export class PlanetaryComputerSentinel2 implements ImageryProvider {
  readonly id = "planetary-computer";
  readonly collection: string;
  readonly nativeGsdM = 10;
  readonly licence = {
    name: "Copernicus Sentinel data terms and conditions",
    url: "https://sentinel.esa.int/documents/247904/690755/Sentinel_Data_Legal_Notice",
    attribution:
      "Contains modified Copernicus Sentinel data, accessed through Microsoft Planetary Computer",
  };
  readonly recipe: RenderRecipe = {
    id: "visual-v1",
    mediaType: "image/png",
    description:
      "ESA true-colour image (TCI, 8 bit). A visual product, not a calibrated raster. Transparent pixels have no data.",
    settings: {
      assets: "visual",
      nodata: "0",
      // Used only when a scene is in a different UTM zone.
      reproject: "bilinear",
      // Used only for overviews. At native resolution, pixels are copied.
      resampling: "average",
    },
  };
  readonly #http: HttpClient;
  readonly #pageSize: number;

  constructor(http: HttpClient, source: SourceConfig) {
    this.#http = http;
    this.collection = source.collection;
    this.#pageSize = source.page_size;
  }

  searchRequest(aoi: Aoi, { start, end }: Period): HttpRequest {
    const url = new URL(SEARCH_URL);
    url.searchParams.set("collections", this.collection);
    url.searchParams.set("intersects", JSON.stringify(aoiPolygon(aoi)));
    // STAC includes both limits. An item at the exact end occurs in two windows and is stored once.
    url.searchParams.set(
      "datetime",
      `${start.toISOString()}/${end.toISOString()}`,
    );
    url.searchParams.set("limit", String(this.#pageSize));
    return { url, accept: "application/geo+json, application/json" };
  }

  async *discover(aoi: Aoi, period: Period): AsyncGenerator<SourceItem[]> {
    const pages = searchPages(this.#http, this.searchRequest(aoi, period));
    for await (const items of pages) {
      yield items.map((item) => this.#sourceItem(item));
    }
  }

  cropRequest(itemId: string, aoi: Aoi): HttpRequest {
    const url = new URL(
      `${RENDER_URL}/${aoi.bounds.join(",")}/${aoi.sizePx}x${aoi.sizePx}.png`,
    );
    const crs = `EPSG:${aoi.epsg}`;
    const query = {
      collection: this.collection,
      item: itemId,
      ...this.recipe.settings,
      coord_crs: crs,
      dst_crs: crs,
    };
    for (const [name, value] of Object.entries(query)) {
      url.searchParams.set(name, value);
    }
    return { url, accept: "image/png" };
  }

  #sourceItem(item: StacItem): SourceItem {
    const { properties } = item;
    if (item.collection !== this.collection) {
      throw new InvalidResponseError(
        `The catalogue returned an item of a different collection: ${item.collection}`,
      );
    }
    const datetime = utc(properties["datetime"]);
    if (datetime === null) {
      throw new InvalidResponseError(
        `${item.id}: the item has no valid datetime`,
      );
    }
    const instruments = properties["instruments"];
    const cloud = properties["eo:cloud_cover"];
    return {
      provider: this.id,
      collection: this.collection,
      itemId: item.id,
      platform: text(properties["platform"]),
      sensor: Array.isArray(instruments) ? instruments.join(",") : null,
      groupKey: text(properties["s2:datatake_id"]),
      datetime,
      publishedAt: utc(properties["created"]),
      processedAt: utc(properties["s2:generation_time"]),
      processingVersion: text(properties["s2:processing_baseline"]),
      cloudPercent: typeof cloud === "number" ? cloud : null,
      nativeGsdM: this.nativeGsdM,
      sourceUrl: item.links?.find(({ rel }) => rel === "self")?.href ?? null,
      footprint: item.geometry,
      raw: item,
    };
  }
}
