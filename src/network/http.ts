import { setTimeout as delay } from "node:timers/promises";
import { errorMessage, HttpError } from "../errors.ts";

export interface HttpRequest {
  url: URL;
  method?: "GET" | "POST";
  /** A value to send as JSON. */
  body?: unknown;
  accept: string;
}

export interface HttpResponse {
  contentType: string;
  bytes: Buffer;
}

export interface HttpOptions {
  fetch?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<unknown>;
  now?: () => Date;
  random?: () => number;
  timeoutMs?: number;
  /** Attempts for each request, the first one included. */
  attempts?: number;
}

const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;
/** A longer Retry-After ends the request. The job then keeps the time for a later run. */
const MAX_RETRY_AFTER_MS = 60_000;
const TRANSIENT_STATUS = new Set([408, 425, 429]);

export function parseRetryAfter(
  value: string | null,
  now: Date,
): Date | undefined {
  if (value === null || value.trim() === "") return undefined;
  const text = value.trim();
  const time = /^\d+$/.test(text)
    ? now.getTime() + Number(text) * 1_000
    : Date.parse(text);
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

export class HttpClient {
  readonly #fetch: typeof fetch;
  readonly #sleep: (milliseconds: number) => Promise<unknown>;
  readonly #now: () => Date;
  readonly #random: () => number;
  readonly #timeoutMs: number;
  readonly #attempts: number;

  constructor(options: HttpOptions = {}) {
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? delay;
    this.#now = options.now ?? (() => new Date());
    this.#random = options.random ?? Math.random;
    this.#timeoutMs = options.timeoutMs ?? 90_000;
    this.#attempts = options.attempts ?? 4;
  }

  async request(request: HttpRequest): Promise<HttpResponse> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#send(request);
      } catch (error) {
        if (!(error instanceof HttpError) || !error.transient) throw error;
        if (attempt >= this.#attempts) throw error;
        const wait = error.retryAt
          ? Math.max(0, error.retryAt.getTime() - this.#now().getTime())
          : 0;
        if (wait > MAX_RETRY_AFTER_MS) throw error;
        const ceiling = Math.min(
          MAX_DELAY_MS,
          BASE_DELAY_MS * 2 ** (attempt - 1),
        );
        await this.#sleep(wait + ceiling * (0.5 + this.#random() / 2));
      }
    }
  }

  async #send({
    url,
    method,
    body,
    accept,
  }: HttpRequest): Promise<HttpResponse> {
    const { host } = url;
    let response: Response;
    let bytes: Buffer;
    try {
      response = await this.#fetch(url, {
        method: method ?? "GET",
        headers: {
          accept,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // A redirect could send the location to a host that is not trusted.
        redirect: "manual",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
      bytes = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const detail = cause ? `: ${errorMessage(cause)}` : "";
      const name = error instanceof Error ? error.name : "Error";
      throw new HttpError(`${host}: request failed (${name}${detail})`, {
        transient: true,
      });
    }
    if (!response.ok) {
      const { status } = response;
      throw new HttpError(`${host}: HTTP ${status}`, {
        status,
        transient: status >= 500 || TRANSIENT_STATUS.has(status),
        retryAt: parseRetryAfter(
          response.headers.get("retry-after"),
          this.#now(),
        ),
      });
    }
    return {
      contentType: response.headers.get("content-type") ?? "",
      bytes,
    };
  }
}
