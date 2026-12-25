/**
 * Error hierarchy for the Nativ SDK.
 *
 * All errors extend {@link NativError} which carries the HTTP status code
 * and raw response body for programmatic inspection.
 */

interface NativErrorOptions {
  statusCode?: number;
  body?: Record<string, unknown>;
  hint?: string;
  cause?: unknown;
}

export class NativError extends Error {
  readonly statusCode?: number;
  readonly body?: Record<string, unknown>;
  /**
   * What to do next, in words you can show to a person or pass to an AI agent.
   * Empty when the message already says it.
   */
  readonly hint: string;

  constructor(message: string, options?: NativErrorOptions) {
    super(message);
    this.name = "NativError";
    this.statusCode = options?.statusCode;
    this.body = options?.body;
    this.hint = options?.hint ?? "";
    if (options?.cause !== undefined) {
      Object.defineProperty(this, "cause", {
        value: options.cause, configurable: true, writable: true,
      });
    }
  }
}

/** Add the usual next step, unless this error did not come from the API. */
function withHint(hint: string, options?: NativErrorOptions): NativErrorOptions {
  return { hint: options?.statusCode === undefined ? "" : hint, ...options };
}

/** Invalid or missing API key (HTTP 401). */
export class AuthenticationError extends NativError {
  constructor(message: string, options?: NativErrorOptions) {
    super(message, withHint(
      "The API key is wrong, expired or revoked. Create a new one at " +
      "https://dashboard.usenativ.com/settings?tab=api-keys and set NATIV_API_KEY to it.",
      options,
    ));
    this.name = "AuthenticationError";
  }
}

/** Not enough credits (HTTP 402). Top up at dashboard.usenativ.com. */
export class InsufficientCreditsError extends NativError {
  constructor(message: string, options?: NativErrorOptions) {
    super(message, withHint(
      "This Nativ workspace has run out of credits. Nothing was generated. " +
      "Add credits at https://dashboard.usenativ.com, then try again.",
      options,
    ));
    this.name = "InsufficientCreditsError";
  }
}

/** Invalid request parameters (HTTP 400 / 422). */
export class ValidationError extends NativError {
  constructor(message: string, options?: NativErrorOptions) {
    super(message, withHint(
      "Nativ did not accept these arguments. Change them before trying again.",
      options,
    ));
    this.name = "ValidationError";
  }
}

/** Resource not found (HTTP 404). */
export class NotFoundError extends NativError {
  constructor(message: string, options?: NativErrorOptions) {
    super(message, withHint(
      "IDs come from the matching list call. Get a current one and try again.",
      options,
    ));
    this.name = "NotFoundError";
  }
}

/** Too many requests (HTTP 429). */
export class RateLimitError extends NativError {
  constructor(message: string, options?: NativErrorOptions) {
    super(message, withHint(
      "Too many requests from this workspace. Wait a minute, then try again.",
      options,
    ));
    this.name = "RateLimitError";
  }
}

/** Nativ API returned a server-side error (HTTP 5xx). */
export class ServerError extends NativError {
  constructor(message: string, options?: NativErrorOptions) {
    super(message, withHint(
      "Nativ had a temporary problem and returned no result. Try once more. If " +
      "it was a paid step, check usage in the dashboard before repeating it.",
      options,
    ));
    this.name = "ServerError";
  }
}
