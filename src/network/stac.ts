import { z } from "zod";
import {
  errorMessage,
  IncompleteDiscoveryError,
  InvalidResponseError,
} from "../errors.ts";
import type { HttpClient, HttpRequest } from "./http.ts";

const linkSchema = z.looseObject({
  rel: z.string(),
  href: z.string(),
  method: z.string().optional(),
  body: z.record(z.string(), z.unknown()).optional(),
  merge: z.boolean().optional(),
});

export const stacItemSchema = z.looseObject({
  // The identifier becomes a directory name, so only safe characters are permitted.
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/),
  collection: z.string(),
  geometry: z.looseObject({ type: z.string() }).nullable(),
  properties: z.record(z.string(), z.unknown()),
  assets: z.record(z.string(), z.unknown()),
  links: z.array(linkSchema).optional(),
});

const pageSchema = z.looseObject({
  type: z.literal("FeatureCollection"),
  features: z.array(stacItemSchema),
  links: z.array(linkSchema).optional(),
});

export type StacItem = z.infer<typeof stacItemSchema>;
type Page = z.infer<typeof pageSchema>;

function parsePage(bytes: Buffer): Page {
  let data: unknown;
  try {
    data = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new InvalidResponseError("The catalogue response is not JSON");
  }
  const page = pageSchema.safeParse(data);
  if (!page.success) {
    const issue = page.error.issues[0];
    throw new InvalidResponseError(
      `The catalogue response is not valid at "${issue?.path.join(".")}": ${issue?.message}`,
    );
  }
  return page.data;
}

function requestKey({ url, method, body }: HttpRequest): string {
  return `${method ?? "GET"} ${url.href} ${body === undefined ? "" : JSON.stringify(body)}`;
}

/** Builds the request for the "next" link, or returns undefined on the last page. */
export function nextRequest(
  page: Page,
  current: HttpRequest,
  trustedOrigin: string,
): HttpRequest | undefined {
  const link = page.links?.find(({ rel }) => rel === "next");
  if (!link) return undefined;
  let url: URL;
  try {
    url = new URL(link.href, current.url);
  } catch (error) {
    throw new IncompleteDiscoveryError(
      `Bad "next" link: ${errorMessage(error)}`,
    );
  }
  if (url.origin !== trustedOrigin) {
    throw new IncompleteDiscoveryError(
      `The "next" link goes to an origin that is not trusted: ${url.origin}`,
    );
  }
  const method = (link.method ?? "GET").toUpperCase();
  if (method === "GET") return { url, method, accept: current.accept };
  if (method !== "POST") {
    throw new IncompleteDiscoveryError(`Unknown "next" method: ${method}`);
  }
  const previous = (current.body ?? {}) as Record<string, unknown>;
  const body = link.merge
    ? { ...previous, ...link.body }
    : (link.body ?? previous);
  return { url, method, body, accept: current.accept };
}

/** Reads every page of a STAC search. It fails if the provider repeats a page request. */
export async function* searchPages(
  http: HttpClient,
  first: HttpRequest,
): AsyncGenerator<StacItem[]> {
  const seen = new Set<string>();
  let request: HttpRequest | undefined = first;
  while (request) {
    const key = requestKey(request);
    if (seen.has(key)) {
      throw new IncompleteDiscoveryError(
        `The catalogue repeated a page link after ${seen.size} pages`,
      );
    }
    seen.add(key);
    const { bytes } = await http.request(request);
    const page = parsePage(bytes);
    yield page.features;
    request = nextRequest(page, request, first.url.origin);
  }
}
