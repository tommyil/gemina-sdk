/**
 * Shared transport-error helpers for the widgets (chat + verification).
 *
 * Extracted verbatim from chat.tsx so both components read thrown SDK errors
 * the same way. Pure and dependency-free: no React, no DOM.
 */

/**
 * The response-like object carried by a thrown transport error. We pull it off
 * by shape rather than `instanceof ResponseError` — robust against duplicated
 * `@gemina/sdk` copies in a bundle (class identity is not shared across
 * copies). On the fetch transport this is the raw `Response`, so `status`,
 * `headers`, and the JSON body are all reachable from here.
 */
export interface ResponseLike {
  status?: number;
  headers?: { get?: (name: string) => string | null };
  json?: () => Promise<unknown>;
  clone?: () => ResponseLike;
}

export function getResponseLike(error: unknown): ResponseLike | undefined {
  if (error !== null && typeof error === 'object' && 'response' in error) {
    const response = (error as { response?: unknown }).response;
    if (response !== null && typeof response === 'object') {
      return response as ResponseLike;
    }
  }
  return undefined;
}

/** Extract an HTTP status from a thrown value, or `undefined`. */
export function httpStatus(error: unknown): number | undefined {
  const status = getResponseLike(error)?.status;
  return typeof status === 'number' ? status : undefined;
}

/** What the standard backend error envelope reliably carries. */
export interface ErrorEnvelope {
  status: number | undefined;
  /** Stable backend `errors[0].error_code`. */
  errorCode: string | undefined;
  /** Human-readable server fallback (`errors[0].description`). */
  description: string | undefined;
}

/**
 * The JSON body of an error response, or `undefined` when there is none to
 * read (not JSON, empty, or already consumed). The fetch body can be read
 * once, so a clone is read and the response is left for the next reader.
 */
async function readJsonBody(response: ResponseLike): Promise<unknown> {
  try {
    const source = typeof response.clone === 'function' ? response.clone() : response;
    return typeof source.json === 'function' ? await source.json() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Read what the backend actually sent on an error. Only the HTTP status and
 * the stable `errors[0].error_code` / `description` are reliable across
 * environments — production strips `errors[0].detail`, so we never touch it.
 * When the body cannot be read the status still stands.
 */
export async function readErrorEnvelope(error: unknown): Promise<ErrorEnvelope> {
  const response = getResponseLike(error);
  const info: ErrorEnvelope = {
    status: typeof response?.status === 'number' ? response.status : undefined,
    errorCode: undefined,
    description: undefined,
  };
  if (response === undefined) {
    return info;
  }

  const body = await readJsonBody(response);
  if (body !== null && typeof body === 'object') {
    const errors = (body as { errors?: unknown }).errors;
    if (
      Array.isArray(errors) &&
      errors.length > 0 &&
      errors[0] !== null &&
      typeof errors[0] === 'object'
    ) {
      const first = errors[0] as { error_code?: unknown; description?: unknown };
      if (typeof first.error_code === 'string') {
        info.errorCode = first.error_code;
      }
      if (typeof first.description === 'string') {
        info.description = first.description;
      }
    }
  }
  return info;
}

const UNPROCESSABLE = 422;
const UNKNOWN_FIELD = 'extra_forbidden';

/**
 * Whether the server refused the request because it does not know `field`:
 * a 422 whose validation body lists the field as one it does not accept,
 * `{ "detail": [{ "loc": ["body", "<field>"], "type": "extra_forbidden" }] }`.
 * Such a request was refused before anything ran. Any other 422, and a body
 * that cannot be read, is not this.
 */
export async function refusedUnknownField(error: unknown, field: string): Promise<boolean> {
  const response = getResponseLike(error);
  if (response?.status !== UNPROCESSABLE) {
    return false;
  }
  const body = await readJsonBody(response);
  const detail = body !== null && typeof body === 'object' ? (body as { detail?: unknown }).detail : undefined;
  if (!Array.isArray(detail)) {
    return false;
  }
  return detail.some((item) => {
    if (item === null || typeof item !== 'object') return false;
    const { loc, type } = item as { loc?: unknown; type?: unknown };
    return type === UNKNOWN_FIELD && Array.isArray(loc) && loc[loc.length - 1] === field;
  });
}
