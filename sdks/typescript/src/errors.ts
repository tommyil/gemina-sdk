import type { DocumentProcessingResultOutDTO, QueryMetaDTO } from './generated';

/** The HTTP response an error was raised for: its status and its body exactly as received. */
export interface GeminaErrorResponse {
  status: number;
  body: string;
}

/**
 * Base class for all hand-written Gemina SDK errors.
 *
 * Transport/HTTP errors raised by the generated client (`ResponseError`,
 * `FetchError`, `RequiredError`) pass through unwrapped — catch those
 * separately if you need HTTP-level detail.
 */
export class GeminaError extends Error {
  /**
   * The HTTP status of the response this error was raised for, when the
   * helper read one (`submitDocument`'s processing and malformed-response
   * errors; from `processDocument`'s submit, the processing error for a
   * failed envelope on an HTTP error and the malformed-response errors).
   * `undefined` otherwise, including when an injected `DocumentApi` returned
   * only a result.
   */
  readonly httpStatus?: number;
  /** That response's body, exactly as received; `undefined` when `httpStatus` is. */
  readonly responseBody?: string;

  constructor(message: string, response?: GeminaErrorResponse) {
    super(message);
    this.name = new.target.name;
    if (response !== undefined) {
      this.httpStatus = response.status;
      this.responseBody = response.body;
    }
    // Restore the prototype chain so `instanceof` works after down-leveling.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown by `GeminaClient.processDocument`, `submitDocument` and the waits
 * on a processing result when processing reaches the terminal `failed`
 * status. `result.errors` carries
 * the failure details (each entry's `error_code` and `description`), and
 * `result.meta.correlationId` the request's id when the API sent one.
 */
export class GeminaProcessingError extends GeminaError {
  /** The full terminal processing result (status `failed`). */
  readonly result: DocumentProcessingResultOutDTO;

  constructor(
    result: DocumentProcessingResultOutDTO,
    message?: string,
    response?: GeminaErrorResponse,
  ) {
    super(message ?? 'Document processing failed', response);
    this.result = result;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown by `GeminaClient.processDocument`, `addExtractionsAndWait` and
 * `waitForProcessingResult` when the overall polling deadline
 * (`timeoutSeconds`) is exceeded before a terminal status is reached.
 * Carries the `correlationId` (and the last seen non-terminal result): pass
 * it to `client.waitForProcessingResult(correlationId)` to keep waiting.
 */
export class GeminaTimeoutError extends GeminaError {
  /** Correlation ID of the still-in-flight processing request. */
  readonly correlationId: string;
  /** Last (non-terminal) result seen before the deadline, if any. */
  readonly lastResult?: DocumentProcessingResultOutDTO;

  constructor(
    correlationId: string,
    lastResult?: DocumentProcessingResultOutDTO,
    message?: string,
  ) {
    super(
      message ??
        `Timed out waiting for document processing result (correlationId: ${correlationId}); ` +
          'resume with waitForProcessingResult(correlationId)',
    );
    this.correlationId = correlationId;
    this.lastResult = lastResult;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Why `waitForIndexingReady` stopped without a `ready` scope:
 * - `unavailable`: the API reports the scope will not become ready (a failed
 *   extraction, no indexable content, or indexing skipped); ordinary search
 *   over results already indexed may still work;
 * - `no_state`: the query carried no `indexingState`, so the scope isn't
 *   exact: pass `endUserId`, or use a session token pinned to an end user;
 * - `unknown_state`: a state this SDK version doesn't know;
 * - `timeout`: still `preparing` when `timeoutSeconds` ran out.
 */
export type GeminaIndexingReason = 'unavailable' | 'no_state' | 'unknown_state' | 'timeout';

/**
 * Thrown by `GeminaClient.waitForIndexingReady` when the scope (`externalId`
 * plus `endUserId`, or the session token's pinned end user) isn't ready and
 * the wait stops. `reason` says why; `lastMeta` is the query meta the error
 * was raised for (for a `timeout`, the last one polled, if any).
 */
export class GeminaIndexingError extends GeminaError {
  readonly reason: GeminaIndexingReason;
  /** The `externalId` the wait was scoped to. */
  readonly externalId: string;
  /** The `endUserId` the wait was scoped to; `undefined` when a pinned session token supplied it. */
  readonly endUserId?: string;
  /** The query meta the error was raised for; `undefined` on a timeout before any query succeeded. */
  readonly lastMeta?: QueryMetaDTO;

  constructor(
    reason: GeminaIndexingReason,
    message: string,
    externalId: string,
    endUserId?: string,
    lastMeta?: QueryMetaDTO,
  ) {
    super(message);
    this.reason = reason;
    this.externalId = externalId;
    this.endUserId = endUserId;
    this.lastMeta = lastMeta;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Why `unwrapWebhook` refused a delivery (contract section 6). */
export type GeminaWebhookVerificationReason =
  | 'missing_header'
  | 'ambiguous_header'
  | 'invalid_timestamp'
  | 'timestamp_out_of_tolerance'
  | 'invalid_secret'
  | 'no_matching_signature'
  | 'invalid_body';

/**
 * Thrown by `unwrapWebhook` when an incoming webhook cannot be verified or
 * parsed. `reason` says why; no other error type leaves the helper.
 */
export class GeminaWebhookVerificationError extends GeminaError {
  readonly reason: GeminaWebhookVerificationReason;
  /** The underlying error, when the refusal came from one (a body that is not JSON, say). */
  readonly cause?: unknown;

  constructor(reason: GeminaWebhookVerificationReason, message: string, cause?: unknown) {
    super(message);
    this.reason = reason;
    // Set explicitly: the ES2020 target has no Error constructor option for it.
    if (cause !== undefined) this.cause = cause;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
