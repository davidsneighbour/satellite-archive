import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aoiPolygon,
  createAoi,
  toUtm,
  toWgs84,
  utmEpsg,
} from "../src/geo/grid.ts";
import { LOCATION } from "./helpers/fixtures.ts";

test("selects the UTM zone and hemisphere", () => {
  assert.equal(utmEpsg(9.5, 100), 32647);
  assert.equal(utmEpsg(51.4779, -0.0015), 32630);
  assert.equal(utmEpsg(-33.86, 151.21), 32756);
});

test("agrees with a published coordinate (CN Tower, Toronto)", () => {
  // 43°38'33.24"N 79°23'13.7"W is 17N 630084 4833438.
  const [x, y] = toUtm(32617, 43.642567, -79.387139);
  assert.ok(Math.abs(x - 630084) < 1, String(x));
  assert.ok(Math.abs(y - 4833438) < 2, String(y));
  const [longitude, latitude] = toWgs84(32617, x, y);
  assert.ok(Math.abs(longitude + 79.387139) < 1e-8);
  assert.ok(Math.abs(latitude - 43.642567) < 1e-8);
});

test("aligns the area with the native pixels and centres it", () => {
  const aoi = createAoi(LOCATION, 2, 10, 2048);
  const [west, south, east, north] = aoi.bounds;
  for (const edge of aoi.bounds) assert.equal(edge % 10, 0);
  assert.equal(east - west, 2000);
  assert.equal(north - south, 2000);
  assert.equal(aoi.sizePx, 200);
  assert.equal(aoi.pixelSizeM, 10);
  const [x, y] = toUtm(aoi.epsg, LOCATION.latitude, LOCATION.longitude);
  assert.ok(Math.abs((west + east) / 2 - x) <= 5);
  assert.ok(Math.abs((south + north) / 2 - y) <= 5);
});

test("large areas become overviews with their real resolution", () => {
  const medium = createAoi(LOCATION, 25, 10, 2048);
  assert.deepEqual([medium.sizePx, medium.pixelSizeM], [1250, 20]);
  const large = createAoi(LOCATION, 100, 10, 2048);
  assert.deepEqual([large.sizePx, large.pixelSizeM], [2000, 50]);
});

test("an area must be a whole number of pixels", () => {
  assert.throws(() => createAoi(LOCATION, 2.005, 10, 2048), /whole number/);
});

test("the identity is stable and changes with the grid", () => {
  const id = createAoi(LOCATION, 2, 10, 2048).id;
  assert.equal(createAoi({ ...LOCATION }, 2, 10, 2048).id, id);
  const moved = { ...LOCATION, latitude: LOCATION.latitude + 0.001 };
  assert.notEqual(createAoi(moved, 2, 10, 2048).id, id);
  assert.notEqual(createAoi(LOCATION, 2, 10, 100).id, id);
});

test("the search polygon is closed and contains the location", () => {
  const ring =
    aoiPolygon(createAoi(LOCATION, 2, 10, 2048)).coordinates[0] ?? [];
  assert.deepEqual(ring[0], ring.at(-1));
  const longitudes = ring.map(([longitude]) => longitude);
  const latitudes = ring.map(([, latitude]) => latitude);
  assert.ok(Math.min(...longitudes) < LOCATION.longitude);
  assert.ok(Math.max(...longitudes) > LOCATION.longitude);
  assert.ok(Math.min(...latitudes) < LOCATION.latitude);
  assert.ok(Math.max(...latitudes) > LOCATION.latitude);
});
