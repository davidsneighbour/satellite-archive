/** Wrong user input: bad options or an invalid configuration file. */
export class UsageError extends Error {
  override name = "UsageError";
}

/** A provider response that does not have the expected content. */
export class InvalidResponseError extends Error {
  override name = "InvalidResponseError";
}

/** The provider did not give the complete list of items for a search. */
export class IncompleteDiscoveryError extends Error {
  override name = "IncompleteDiscoveryError";
}

/** A request that failed after all permitted attempts. The message never contains the URL, because URLs hold coordinates. */
export class HttpError extends Error {
  override name = "HttpError";
  readonly transient: boolean;
  readonly status: number | undefined;
  /** The earliest time at which the provider permits a new request. */
  readonly retryAt: Date | undefined;

  constructor(
    message: string,
    options: {
      transient: boolean;
      status?: number | undefined;
      retryAt?: Date | undefined;
    },
  ) {
    super(message);
    this.transient = options.transient;
    this.status = options.status;
    this.retryAt = options.retryAt;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
