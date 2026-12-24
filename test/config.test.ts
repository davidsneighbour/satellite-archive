import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { loadLocations, loadSources, parseLocations } from "../src/config.ts";
import { monthlyWindows, parseDay } from "../src/dates.ts";

const valid = `[locations.home]
latitude = 1.5
longitude = 2.5
timezone = "UTC"
areas_km = [2, 10]`;

test("the tracked configuration files are valid", () => {
  const config = join(import.meta.dirname, "../config");
  assert.equal(loadLocations(join(config, "locations.example.toml")).length, 1);
  assert.equal(loadSources(join(config, "sources.toml")).length, 1);
});

test("accepts a valid location", () => {
  assert.deepEqual(parseLocations(valid, "test")[0]?.areas_km, [2, 10]);
});

for (const [name, from, to, message] of [
  ["latitude", "latitude = 1.5", "latitude = 91", /home\.latitude/],
  ["time zone", '"UTC"', '"Mars/Base"', /unknown time zone/],
  ["area", "[2, 10]", "[0]", /areas_km/],
  ["duplicate area", "[2, 10]", "[2, 2]", /duplicate area/],
  ["unknown key", "areas_km", "radius_km", /radius_km/],
  ["name", "locations.home", 'locations."../x"', /letters/],
] as const) {
  test(`rejects a bad ${name}`, () => {
    assert.throws(
      () => parseLocations(valid.replace(from, to), "test"),
      message,
    );
  });
}

test("a syntax error does not show the content of the file", () => {
  assert.throws(
    () => parseLocations("latitude = 12.345 oops", "test"),
    (error: Error) => !error.message.includes("12.345"),
  );
});

test("dates must exist", () => {
  assert.throws(() => parseDay("2026-02-30", "--since"), /YYYY-MM-DD/);
  assert.throws(() => parseDay("24.12.2026", "--since"), /YYYY-MM-DD/);
});

test("windows split at months and leave no gap", () => {
  const start = parseDay("2025-12-15", "--since");
  const end = parseDay("2026-02-02", "--until");
  const windows = monthlyWindows({ start, end });
  assert.deepEqual(
    windows.map((window) => window.start.toISOString().slice(0, 10)),
    ["2025-12-15", "2026-01-01", "2026-02-01"],
  );
  assert.deepEqual(windows[0]?.end, windows[1]?.start);
  assert.deepEqual(windows[1]?.end, windows[2]?.start);
  assert.deepEqual(windows[2]?.end, end);
});
