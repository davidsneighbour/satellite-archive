import { createHash } from "node:crypto";
import proj4 from "proj4";
import type { LocationConfig } from "../config.ts";
import { UsageError } from "../errors.ts";

/** Increase this number when the grid calculation changes, so that new crops cannot replace archived crops. */
export const GRID_VERSION = 1;

/** West, south, east, and north edges in metres on the UTM grid. */
export type Bounds = readonly [number, number, number, number];
/** Longitude, then latitude, as GeoJSON requires. */
export type Position = [number, number];

export interface Polygon {
  type: "Polygon";
  coordinates: Position[][];
}

/** A square area of interest on a fixed, pixel-aligned UTM grid. */
export interface Aoi {
  id: string;
  location: string;
  sizeKm: number;
  epsg: number;
  bounds: Bounds;
  centre: { latitude: number; longitude: number };
  nativeGsdM: number;
  /** The real size of one pixel in the rendered crop. */
  pixelSizeM: number;
  /** Width and height of the rendered crop. */
  sizePx: number;
}

function utmDefinition(epsg: number): string {
  const south = epsg >= 32700;
  const zone = epsg - (south ? 32700 : 32600);
  return `+proj=utm +zone=${zone} ${south ? "+south " : ""}+datum=WGS84 +units=m +no_defs`;
}

/** The conventional 6° zone. The exceptions for Norway and Svalbard are not applied. */
export function utmEpsg(latitude: number, longitude: number): number {
  const zone = Math.floor((longitude + 180) / 6) + 1;
  return (latitude >= 0 ? 32600 : 32700) + zone;
}

export function toUtm(
  epsg: number,
  latitude: number,
  longitude: number,
): Position {
  return proj4(utmDefinition(epsg)).forward([longitude, latitude]) as Position;
}

export function toWgs84(epsg: number, x: number, y: number): Position {
  return proj4(utmDefinition(epsg)).inverse([x, y]) as Position;
}

export function createAoi(
  location: LocationConfig,
  sizeKm: number,
  nativeGsdM: number,
  maxRenderPx: number,
): Aoi {
  const nativePx = Math.round((sizeKm * 1000) / nativeGsdM);
  if (nativePx < 1 || Math.abs(nativePx * nativeGsdM - sizeKm * 1000) > 1e-6) {
    throw new UsageError(
      `${location.name}: an area of ${sizeKm} km is not a whole number of ${nativeGsdM} m pixels`,
    );
  }
  // A whole-number factor keeps the overview grid aligned with the native pixels.
  let factor = Math.ceil(nativePx / maxRenderPx);
  while (nativePx % factor !== 0) factor += 1;

  const epsg = utmEpsg(location.latitude, location.longitude);
  const [x, y] = toUtm(epsg, location.latitude, location.longitude);
  const side = nativePx * nativeGsdM;
  const west = Math.round((x - side / 2) / nativeGsdM) * nativeGsdM;
  const south = Math.round((y - side / 2) / nativeGsdM) * nativeGsdM;
  const bounds: Bounds = [west, south, west + side, south + side];
  const sizePx = nativePx / factor;
  const identity = JSON.stringify([
    GRID_VERSION,
    location.name,
    epsg,
    bounds,
    sizePx,
  ]);
  const hash = createHash("sha256").update(identity).digest("hex").slice(0, 12);

  return {
    id: `${String(sizeKm).replace(".", "p")}km-${hash}`,
    location: location.name,
    sizeKm,
    epsg,
    bounds,
    centre: { latitude: location.latitude, longitude: location.longitude },
    nativeGsdM,
    pixelSizeM: nativeGsdM * factor,
    sizePx,
  };
}

/** The area as a WGS84 polygon. Extra points on each edge follow the curve of the projected square. */
export function aoiPolygon(aoi: Aoi, segments = 4): Polygon {
  const [west, south, east, north] = aoi.bounds;
  const corners: Position[] = [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
  ];
  const ring: Position[] = [];
  corners.forEach(([x, y], index) => {
    const [nextX, nextY] = corners[(index + 1) % corners.length] as Position;
    for (let step = 0; step < segments; step += 1) {
      const t = step / segments;
      const [lon, lat] = toWgs84(
        aoi.epsg,
        x + (nextX - x) * t,
        y + (nextY - y) * t,
      );
      ring.push([Number(lon.toFixed(7)), Number(lat.toFixed(7))]);
    }
  });
  ring.push(ring[0] as Position);
  return { type: "Polygon", coordinates: [ring] };
}
