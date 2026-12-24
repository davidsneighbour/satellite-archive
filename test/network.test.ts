import assert from "node:assert/strict";
import { test } from "node:test";
import { createAoi } from "../src/geo/grid.ts";
import type { HttpRequest } from "../src/network/http.ts";
import { parseRetryAfter } from "../src/network/http.ts";
import { searchPages } from "../src/network/stac.ts";
import { PlanetaryComputerSentinel2 } from "../src/providers/planetary-computer.ts";
import {
  fakeHttp,
  type Handler,
  JUNE,
  LOCATION,
  page,
  SOURCE,
  stacItem,
} from "./helpers/fixtures.ts";

const START = "https://catalogue.example/api/search";
const request: HttpRequest = {
  url: new URL(START),
  accept: "application/json",
};

async function collect(handler: Handler, first = request) {
  const { http, requests } = fakeHttp(handler);
  const ids: string[] = [];
  for await (const items of searchPages(http, first)) {
    ids.push(...items.map(({ id }) => id));
  }
  return { ids, requests };
}

test("builds the search from the complete area", () => {
  const { http } = fakeHttp(() => page([]));
  const provider = new PlanetaryComputerSentinel2(http, SOURCE);
  const aoi = createAoi(LOCATION, 2, 10, 2048);
  const query = provider.searchRequest(aoi, JUNE).url.searchParams;
  assert.equal(query.get("collections"), "sentinel-2-l2a");
  assert.equal(query.get("limit"), "100");
  assert.equal(
    query.get("datetime"),
    "2026-06-01T00:00:00.000Z/2026-07-01T00:00:00.000Z",
  );
  const geometry = JSON.parse(query.get("intersects") ?? "");
  assert.equal(geometry.type, "Polygon");
  // Longitude comes first.
  assert.ok(Math.abs(geometry.coordinates[0][0][0]) < 1);
});

test("follows relative GET links to the last page", async () => {
  const { ids, requests } = await collect((url) => {
    const token = url.searchParams.get("token");
    if (token === null) return page([stacItem("A")], { href: "?token=2" });
    if (token === "2") return page([], { href: "search?token=3" });
    return page([stacItem("B")]);
  });
  assert.deepEqual(ids, ["A", "B"]);
  assert.equal(requests[2]?.href, `${START}?token=3`);
});

test("follows POST links and merges their body", async () => {
  const bodies: unknown[] = [];
  const first = { ...request, method: "POST" as const, body: { limit: 5 } };
  const { ids } = await collect((_url, init) => {
    bodies.push(JSON.parse(String(init.body)));
    if (bodies.length > 1) return page([stacItem("B")]);
    const next = {
      href: START,
      method: "POST",
      merge: true,
      body: { token: "t" },
    };
    return page([stacItem("A")], next);
  }, first);
  assert.deepEqual(ids, ["A", "B"]);
  assert.deepEqual(bodies, [{ limit: 5 }, { limit: 5, token: "t" }]);
});

test("a POST link without merge replaces the body", async () => {
  const bodies: unknown[] = [];
  const first = { ...request, method: "POST" as const, body: { limit: 5 } };
  await collect((_url, init) => {
    bodies.push(JSON.parse(String(init.body)));
    if (bodies.length > 1) return page([]);
    return page([], { href: START, method: "POST", body: { token: "t" } });
  }, first);
  assert.deepEqual(bodies[1], { token: "t" });
});

test("fails when the catalogue repeats a page", async () => {
  const handler: Handler = () => page([stacItem("A")], { href: "?token=2" });
  await assert.rejects(collect(handler), /repeated a page link/);
});

test("does not follow a link to a different origin", async () => {
  const next = { href: "https://attacker.example/search" };
  await assert.rejects(
    collect(() => page([], next)),
    /not trusted/,
  );
});

test("rejects an item with an unsafe identifier", async () => {
  await assert.rejects(
    collect(() => page([stacItem("../x")])),
    /not valid/,
  );
});

test("repeats a request after a temporary error", async () => {
  let calls = 0;
  const { http, sleeps } = fakeHttp(() => {
    calls += 1;
    if (calls === 1) return new Response("", { status: 503 });
    if (calls === 2) {
      return new Response("", { status: 429, headers: { "retry-after": "7" } });
    }
    return new Response("ok");
  });
  assert.equal((await http.request(request)).bytes.toString(), "ok");
  assert.deepEqual(sleeps, [1_000, 7_000 + 2_000]);
});

test("does not repeat a permanent error, and hides the URL", async () => {
  const url = new URL(`${START}?intersects=12.345`);
  const { http, requests } = fakeHttp(() => new Response("", { status: 400 }));
  await assert.rejects(http.request({ ...request, url }), {
    message: "catalogue.example: HTTP 400",
    transient: false,
  });
  assert.equal(requests.length, 1);
});

test("stops when the provider requests a long pause", async () => {
  const headers = { "retry-after": "3600" };
  const { http, requests } = fakeHttp(
    () => new Response("", { status: 429, headers }),
  );
  await assert.rejects(http.request(request), {
    retryAt: new Date("2026-07-01T13:00:00.000Z"),
  });
  assert.equal(requests.length, 1);
});

test("a network failure is temporary, with a limit for the attempts", async () => {
  const { http, requests } = fakeHttp(() => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(http.request(request), { transient: true });
  assert.equal(requests.length, 4);
});

test("reads both forms of Retry-After", () => {
  const now = new Date("2026-07-01T12:00:00Z");
  assert.equal(parseRetryAfter("60", now)?.getTime(), now.getTime() + 60_000);
  assert.deepEqual(
    parseRetryAfter("Wed, 01 Jul 2026 12:05:00 GMT", now),
    new Date("2026-07-01T12:05:00Z"),
  );
  assert.equal(parseRetryAfter("soon", now), undefined);
});
