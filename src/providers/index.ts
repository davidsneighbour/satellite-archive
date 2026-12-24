import type { SourceConfig } from "../config.ts";
import type { HttpClient } from "../network/http.ts";
import { PlanetaryComputerSentinel2 } from "./planetary-computer.ts";
import type { ImageryProvider } from "./types.ts";

/** Add new providers here and to the source schema in config.ts. */
export function createProvider(
  http: HttpClient,
  source: SourceConfig,
): ImageryProvider {
  return new PlanetaryComputerSentinel2(http, source);
}
