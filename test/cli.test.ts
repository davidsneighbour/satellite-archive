import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = join(import.meta.dirname, "..");

function cli(...args: string[]) {
  const config = ["--config", "config/locations.example.toml"];
  const options = args.length > 1 ? [...args, ...config] : args;
  return spawnSync(process.execPath, ["src/cli.ts", ...options], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

test("shows the help", () => {
  const { status, stdout } = cli("--help");
  assert.equal(status, 0);
  assert.match(stdout, /backfill/);
});

for (const [name, args, message] of [
  ["command", ["explode", "--location", "example"], /Give one command/],
  ["option", ["stats", "--location", "example", "--force"], /not available/],
  ["location", ["sync", "--location", "nowhere"], /unknown location/],
  ["area", ["sync", "--location", "example", "--aoi", "3"], /not configured/],
  ["missing date", ["backfill", "--location", "example"], /--since/],
  ["number", ["sync", "--location", "example", "--limit", "x"], /--limit/],
] as const) {
  test(`exits with code 2 for a wrong ${name}`, () => {
    const { status, stderr } = cli(...args);
    assert.equal(status, 2);
    assert.match(stderr, message);
  });
}
