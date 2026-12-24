import type { Period } from "../dates.ts";
import type { Aoi } from "../geo/grid.ts";
import type { HttpRequest } from "../network/http.ts";

/** One catalogue item with its provenance. Unknown values are null. */
export interface SourceItem {
  provider: string;
  collection: string;
  itemId: string;
  platform: string | null;
  sensor: string | null;
  /** Items with the same key come from the same overpass. */
  groupKey: string | null;
  /** The catalogue time, unchanged. For Sentinel-2 this can be the start of the datatake. */
  datetime: string;
  publishedAt: string | null;
  processedAt: string | null;
  processingVersion: string | null;
  cloudPercent: number | null;
  nativeGsdM: number;
  sourceUrl: string | null;
  footprint: unknown;
  /** The complete item as the catalogue supplied it. */
  raw: unknown;
}

export interface RenderRecipe {
  /** Part of the crop identity. Use a new identifier when any setting changes. */
  id: string;
  mediaType: "image/png";
  settings: Record<string, string>;
  description: string;
}

export interface ImageryProvider {
  readonly id: string;
  readonly collection: string;
  readonly nativeGsdM: number;
  readonly recipe: RenderRecipe;
  readonly licence: { name: string; url: string; attribution: string };
  discover(aoi: Aoi, period: Period): AsyncGenerator<SourceItem[]>;
  cropRequest(itemId: string, aoi: Aoi): HttpRequest;
}
