# Satellite archive

Satellite archive collects satellite imagery of the locations that you configure and keeps it permanently on your own disk. It finds new scenes, and it can fill the archive with historical scenes. It needs no account, no API key, and no paid service.

The archive keeps cloudy scenes, partial scenes, adjacent tiles, and reprocessed versions. It never removes a scene because a better one exists.

The first supported source is Sentinel-2 L2A from the [Microsoft Planetary Computer](https://planetarycomputer.microsoft.com/), with a native resolution of 10 m.

## Installation

You need Node.js 24 or later. Node.js runs the TypeScript files directly, so there is no build step.

```bash
npm ci
cp config/locations.example.toml config/locations.local.toml
```

Enter your locations in `config/locations.local.toml`. Git ignores this file.

## Configuration

```toml
[locations.home]
latitude = 51.4779
longitude = -0.0015
timezone = "Europe/London"
areas_km = [2, 10]
```

Each value in `areas_km` is the full side length of a square around the location, not a radius. You can add more than one location.

`config/sources.toml` contains the settings of the imagery sources. A crop has a maximum of `max_render_px` pixels on each side. A larger area becomes an overview with a lower resolution, and the database records its real pixel size:

| Area | Crop size | Pixel size |
| --- | --- | --- |
| 2 km | 200 × 200 | 10 m |
| 10 km | 1000 × 1000 | 10 m |
| 25 km | 1250 × 1250 | 20 m |
| 100 km | 2000 × 2000 | 50 m |

If you change the coordinates, an area, or the maximum crop size, the area gets a new identity. New crops then have different file names and cannot replace the old ones. `stats` shows both areas.

## Commands

```bash
npm run archive -- --help

# Show which scenes exist. This writes nothing.
npm run archive -- sync --location home --aoi 2 --dry-run

# Download new scenes from the last 30 days.
npm run archive -- sync --location home

# Download historical scenes, 10 crops in each run.
npm run archive -- backfill --location home --since 2026-01-01 --until 2026-06-30

# Download the complete period in one run.
npm run archive -- backfill --location home --since 2026-01-01 --until 2026-06-30 --limit all

# Repeat failed searches and download the crops that are due.
npm run archive -- retry --location home

npm run archive -- stats --location home
npm run archive -- verify --location home
```

Dates are UTC days. The `--since` day and the `--until` day are both included.

You can stop a command at any time and run it again. Completed crops are not downloaded again, unless the file is missing, the checksum is wrong, or you use `--force`.

If you did not run `sync` for longer than the lookback period, it starts where the previous sync stopped.

### Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | A search or a download failed, or `verify` found a problem |
| 2 | Wrong options or an invalid configuration |

## Data layout

```text
data/
├── archive.sqlite      # metadata, job status, and checksums
├── lock.sqlite         # permits only one writer at a time
├── tmp/                # incomplete downloads, emptied at each start
└── images/<location>/<provider>/<platform>/<year>/<month>/<item>/<area>-<recipe>.png
```

The database keeps the complete catalogue item, the grid of each area, the render settings, the licence, and the SHA-256 checksum of each crop. Scenes with the same `group_key` in `source_items` come from the same overpass.

### Crop status

| Status | Meaning |
| --- | --- |
| `pending` | Not downloaded yet |
| `complete` | In the archive. `coverage` is the fraction of the area that has data |
| `failed` | The download failed. A later run tries again after `next_retry_at` |
| `unavailable` | The scene has no data in the area, or the provider does not have the image. Only `--force` tries again |

## Backup

Make sure that no command is running. Then copy the complete data directory, for example with `rsync -a data/ /mnt/backup/satellite-archive/`. The images and the database belong together. Run `verify` after you restore a backup.

Do not keep the archive on an SD card. Use an external disk, and use a local file system, because the lock is not reliable on all network file systems.

## Docker

```bash
mkdir -p data
docker compose build
docker compose run --rm archive sync --location home
```

Set `ARCHIVE_DATA` to use a different data directory. Set `ARCHIVE_UID` and `ARCHIVE_GID` if your user ID is not 1000. The directory must exist before you start the container. The private configuration is mounted and never becomes part of the image.

## Problems

* **`Another process uses this archive`**: a different command is running. The lock ends with that process, also after a crash.
* **`HTTP 429` or `HTTP 503`**: the provider is busy. The program waits and repeats the request. After five consecutive failures it stops the downloads, and the other crops stay pending.
* **`verify` reports missing or corrupt files**: run `verify --repair`, then `retry`.
* **`verify` reports unknown files**: the database does not know these files. The program does not delete them.

## Known limitations

* A crop is a rendered picture (the ESA true-colour image), not a scientific raster. You cannot calculate vegetation indices from it. The stored catalogue item identifies the original product.
* The catalogue time of a Sentinel-2 item can be the start of the recording and not the exact time above your location.
* Very dark pixels, for example in cloud shadows, can have the value 0 in the source. They are transparent, the same as pixels without data. `stats` counts a crop as partial only when its coverage is below 99.9%.
* The cloud percentage applies to the complete scene of approximately 110 × 110 km, not to your area.
* "Up" in a crop is grid north. The difference from true north is less than 3° up to 60° latitude.
* The special UTM zones for Norway and Svalbard are not used. Some scenes there are resampled.

## Privacy

The configuration, the data directory, and the database disclose your locations. Git and the Docker build ignore them. The program sends the area to the imagery provider, because a search is not possible without it. Error messages do not contain URLs, because these include coordinates.

## Development

```bash
npm run check
```

This command runs Biome, the TypeScript checks, and the tests. The tests do not use the network.

To add a source, implement `ImageryProvider` from `src/providers/types.ts`, then extend `src/providers/index.ts` and the source schema in `src/config.ts`. If you change the render settings of a provider, also change the recipe identifier.

## Attribution

Contains modified Copernicus Sentinel data, accessed through Microsoft Planetary Computer. The [Sentinel data legal notice](https://sentinel.esa.int/documents/247904/690755/Sentinel_Data_Legal_Notice) applies to the images.

The pixel-aligned grid follows the approach of [dev-Armaan/satellites](https://github.com/dev-Armaan/satellites) (MIT). This project contains no code from it.

## Licence

The software has the [MIT licence](LICENSE). This licence does not apply to the images. See [Attribution](#attribution).
