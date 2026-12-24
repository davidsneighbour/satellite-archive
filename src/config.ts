import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import { z } from "zod";
import { errorMessage, UsageError } from "./errors.ts";

const slug = z
  .string()
  .regex(
    /^[a-z0-9]+(-[a-z0-9]+)*$/,
    "use lower-case letters, digits, and single hyphens",
  );

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const locationSchema = z.strictObject({
  // UTM is defined between these latitudes only.
  latitude: z.number().min(-80).max(84),
  longitude: z.number().min(-180).lt(180),
  timezone: z.string().refine(isTimeZone, "unknown time zone"),
  areas_km: z
    .array(z.number().positive().max(200))
    .min(1)
    .refine((areas) => new Set(areas).size === areas.length, "duplicate area"),
});

const sourceSchema = z.strictObject({
  enabled: z.boolean(),
  provider: z.literal("planetary-computer"),
  collection: z.literal("sentinel-2-l2a"),
  max_render_px: z.int().min(16).max(4096),
  page_size: z.int().min(1).max(1000),
});

const locationsFile = z.strictObject({
  locations: z.record(slug, locationSchema),
});
const sourcesFile = z.strictObject({ sources: z.record(slug, sourceSchema) });

export type LocationConfig = z.infer<typeof locationSchema> & { name: string };
export type SourceConfig = z.infer<typeof sourceSchema> & { name: string };

export function parseConfig<T>(
  text: string,
  schema: z.ZodType<T>,
  label: string,
): T {
  let data: unknown;
  try {
    data = parse(text);
  } catch {
    // The parser quotes the source line in its message. That line can hold private coordinates.
    throw new UsageError(`${label}: this is not valid TOML`);
  }
  const result = schema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const reason =
        issue.code === "invalid_key" ? issue.issues[0]?.message : issue.message;
      return `  ${issue.path.join(".") || "(root)"}: ${reason}`;
    });
    throw new UsageError(
      `${label}: invalid configuration\n${issues.join("\n")}`,
    );
  }
  return result.data;
}

function read(path: string, hint: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new UsageError(
      `Cannot read ${path}: ${errorMessage(error)}\n${hint}`,
    );
  }
}

export function parseLocations(text: string, label: string): LocationConfig[] {
  const { locations } = parseConfig(text, locationsFile, label);
  return Object.entries(locations).map(([name, value]) => ({ name, ...value }));
}

export function parseSources(text: string, label: string): SourceConfig[] {
  const { sources } = parseConfig(text, sourcesFile, label);
  return Object.entries(sources).map(([name, value]) => ({ name, ...value }));
}

export function loadLocations(path: string): LocationConfig[] {
  const hint =
    "Copy config/locations.example.toml to config/locations.local.toml.";
  return parseLocations(read(path, hint), path);
}

export function loadSources(path: string): SourceConfig[] {
  return parseSources(
    read(path, "The project supplies config/sources.toml."),
    path,
  );
}
