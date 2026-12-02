import {
  BillingApi,
  ChatApi,
  Configuration,
  DocumentApi,
  DocumentProcessingResultOutDTOFromJSON,
  FilesApi,
  FileTagApi,
  ResponseError,
  RetrievalApi,
  SessionsApi,
  SubscriptionsApi,
  TemplatesApi,
  WebhooksApi,
  ResponseStatus,
  type ApiResponse,
  type ChatQueryOutDTO,
  type CreateDocumentProcessingRequestRequest,
  type CreateWebDocumentProcessingRequestRequest,
  type DocumentAddExtractionsOutDTO,
  type DocumentProcessingResultOutDTO,
  type FetchAPI,
  type HTTPHeaders,
  type InitOverrideFunction,
  type Middleware,
  type ModelType,
  type QueryMetaDTO,
  type RetrievalQueryOutDTO,
  type UploadExtractionTypeEnum,
} from './generated';
import {
  GeminaError,
  GeminaIndexingError,
  GeminaProcessingError,
  GeminaTimeoutError,
  type GeminaErrorResponse,
  type GeminaIndexingReason,
} from './errors';

/** Default Gemina API base URL. */
export const DEFAULT_BASE_URL = 'https://api.gemina.co';

const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_INITIAL_INTERVAL_SECONDS = 2.0;
const DEFAULT_MAX_INTERVAL_SECONDS = 15.0;
const BACKOFF_MULTIPLIER = 1.5;
// Transient poll failures (the document is already submitted; a
// load-balancer blip must not orphan it) are retried up to this many
// CONSECUTIVE times before the last error is rethrown unchanged.
const MAX_CONSECUTIVE_POLL_FAILURES = 3;
const JITTER_MIN = 0.8;
const JITTER_SPAN = 0.4; // jitter factor is JITTER_MIN + JITTER_SPAN * random() -> [0.8, 1.2)

const TERMINAL_STATUSES: ReadonlySet<ResponseStatus> = new Set<ResponseStatus>([
  ResponseStatus.Success,
  ResponseStatus.Partial,
  ResponseStatus.Empty,
  ResponseStatus.Failed,
]);

/** Generated API instances to use instead of lazily constructed ones (test injection). */
export interface GeminaClientApis {
  documents?: DocumentApi;
  retrieval?: RetrievalApi;
  chat?: ChatApi;
  templates?: TemplatesApi;
  files?: FilesApi;
  fileTag?: FileTagApi;
  sessions?: SessionsApi;
  subscriptions?: SubscriptionsApi;
  billing?: BillingApi;
  webhooks?: WebhooksApi;
}

/** Optional knobs for the `GeminaClient` constructor. */
export interface GeminaClientOptions {
  /** Custom fetch implementation (defaults to the global `fetch`). */
  fetchApi?: FetchAPI;
  /** Extra headers to send with every request. */
  headers?: HTTPHeaders;
  /** Generated-client middleware applied to every request. */
  middleware?: Middleware[];
  /**
   * Pre-built generated `Configuration` — overrides `apiKey`/`baseUrl`
   * entirely. Advanced/internal (used by `withSessionToken`).
   */
  configuration?: Configuration;
  /** Override the lazily constructed generated API instances (test injection). */
  apis?: GeminaClientApis;
}

/**
 * A document to process: a `Blob`/`File` (uploaded via multipart
 * `POST /v1/documents/requests`) or a `{ url }` reference (submitted via
 * `POST /v1/documents/requests/web`). In Node, wrap a `Buffer` with
 * `new Blob([buf])` — a filename and content type are derived automatically
 * from the data's magic bytes when the blob doesn't carry them, so you don't
 * need to construct a `File` yourself.
 */
export type DocumentSource = Blob | { url: string };

/** Options for `GeminaClient.submitDocument`: the submit endpoints' form fields. */
export interface SubmitDocumentOptions {
  /** External identifier for the document. Auto-generated (UUID) when omitted. */
  externalId?: string;
  /** Template ID for `custom_template` extraction. */
  templateId?: string;
  /** Model type override. */
  modelType?: ModelType;
  /** Use the Thinking model. */
  thinking?: boolean;
  /** Use the Evaluation model. */
  evaluation?: boolean;
  /** Use the Correction model. */
  correction?: boolean;
  /** Include coordinates in the extraction results. */
  includeCoordinates?: boolean;
  /** End-user ID to associate with the document. */
  endUserId?: string;
}

/**
 * The polling knobs every wait takes (`processDocument`,
 * `addExtractionsAndWait`, `waitForProcessingResult`, `waitForIndexingReady`).
 */
export interface PollingOptions {
  /** Overall deadline in seconds (default 300). */
  timeoutSeconds?: number;
  /** First poll interval in seconds (default 2.0; grows x1.5 per attempt). */
  initialIntervalSeconds?: number;
  /** Poll interval cap in seconds (default 15.0). */
  maxIntervalSeconds?: number;

  // Test injection
  /** Sleep function (seconds). Defaults to a real `setTimeout` wait. */
  sleepFn?: (seconds: number) => Promise<void>;
  /** Random source in [0, 1) for the jitter factor. Defaults to `Math.random`. */
  random?: () => number;
}

/** Options for `GeminaClient.processDocument`: the form fields plus polling knobs. */
export interface ProcessDocumentOptions extends SubmitDocumentOptions, PollingOptions {}

/** Options for `GeminaClient.waitForIndexingReady`: the scope's end user plus polling knobs. */
export interface IndexingWaitOptions extends PollingOptions {
  /**
   * The end user the document was uploaded with (the submit's `endUserId`).
   * Leave it out only on a client whose session token is pinned to that end
   * user: the token then supplies it on the query.
   */
  endUserId?: string;
}

/** Options for `GeminaClient.addExtractionsAndWait`. */
export interface AddExtractionsOptions extends PollingOptions {
  /** Template ID for `custom_template` extraction. */
  templateId?: string;
  /** Model type override. */
  modelType?: ModelType;
  /** Use the Thinking model. */
  thinking?: boolean;
  /** Use the Evaluation model. */
  evaluation?: boolean;
  /** Use the Correction model. */
  correction?: boolean;
  /** Include coordinates in the extraction results. */
  includeCoordinates?: boolean;
}

/** A magic-byte-sniffed document format. */
interface SniffedFormat {
  ext: string;
  type: string;
}

/**
 * ISO-BMFF `ftyp` major brands mapped to still-image formats. Sequence/burst
 * brands (`msf1`, `hevc`, `hevx`) are deliberately NOT mapped: the API
 * rejects burst containers, and an anonymous octet-stream part produces a
 * clean 415 instead of mislabeling them as stills the server would then
 * choke on.
 */
const FTYP_BRAND_FORMATS: Record<string, SniffedFormat> = {
  heic: { ext: '.heic', type: 'image/heic' },
  heix: { ext: '.heic', type: 'image/heic' },
  mif1: { ext: '.heif', type: 'image/heif' },
  heim: { ext: '.heif', type: 'image/heif' },
  heis: { ext: '.heif', type: 'image/heif' },
  avif: { ext: '.avif', type: 'image/avif' },
  // avis (animated AVIF) is deliberately mapped, unlike the HEIF sequence
  // brands: the API accepts animated AVIF and processes its first frame.
  avis: { ext: '.avif', type: 'image/avif' },
};

/**
 * Best-effort magic-byte sniff of the API-supported formats. Returns
 * `undefined` for anything unrecognized.
 */
function sniffFormat(bytes: Uint8Array): SniffedFormat | undefined {
  const ascii = (start: number, end: number): string =>
    bytes.length >= end ? String.fromCharCode(...bytes.subarray(start, end)) : '';
  if (ascii(0, 4) === '%PDF') return { ext: '.pdf', type: 'application/pdf' };
  if (bytes[0] === 0x89 && ascii(1, 4) === 'PNG') return { ext: '.png', type: 'image/png' };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: '.jpg', type: 'image/jpeg' };
  }
  if (ascii(0, 4) === 'GIF8') return { ext: '.gif', type: 'image/gif' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    return { ext: '.webp', type: 'image/webp' };
  }
  if (ascii(4, 8) === 'ftyp') return FTYP_BRAND_FORMATS[ascii(8, 12)];
  return undefined;
}

/**
 * `application/octet-stream` is what encoders default to when they know
 * nothing — it carries no information, so treat it like an empty type and
 * re-sniff.
 */
function hasUsefulType(type: string): boolean {
  return type !== '' && type !== 'application/octet-stream';
}

/**
 * Give an anonymous blob a real filename/content type before it hits the
 * multipart encoder. A bare `Blob` reaches `FormData` as filename `"blob"`
 * with type `application/octet-stream` — extensionless and untyped, so the
 * documents ingress (declared MIME OR extension) 415s even for supported
 * formats. Sniffs the magic bytes and wraps the blob in a named, typed
 * `File`; blobs that don't sniff (and have nothing to gain) pass through
 * unchanged. The fast path — a `File` that already has a name and a useful
 * type — is allocation-free.
 *
 * On runtimes without a global `File` (Node 18: `Blob` is global but `File`
 * is not), the blob is passed through unwrapped — there is nothing portable
 * to wrap it in, and the server-side declared-MIME/extension fallbacks cover
 * those users exactly as before this normalization existed.
 */
async function normalizeBlobSource(source: Blob): Promise<Blob> {
  if (typeof File === 'undefined') {
    return source; // Node 18: no global File to wrap with — pass through
  }
  const isFile = source instanceof File;
  if (isFile && hasUsefulType(source.type)) {
    return source; // fast path: already named and typed
  }
  const head = new Uint8Array(await source.slice(0, 32).arrayBuffer());
  const sniffed = sniffFormat(head);
  if (sniffed === undefined) {
    return source; // unrecognized data: submit unchanged (historical behavior)
  }
  const name = isFile && source.name !== '' ? source.name : `document${sniffed.ext}`;
  const type = hasUsefulType(source.type) ? source.type : sniffed.type;
  return new File([source], name, { type });
}

function defaultSleep(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

function generateExternalId(): string {
  const cryptoObj = (globalThis as { crypto?: Crypto }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  // Fallback for runtimes without WebCrypto: random hex label (not for security).
  let hex = '';
  for (let i = 0; i < 32; i++) {
    hex += Math.floor(Math.random() * 16).toString(16);
  }
  return hex;
}

function isTerminal(status: ResponseStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** Options for {@link GeminaClient.conversation}. */
export interface ConversationOptions {
  /**
   * End-user id forwarded with each turn (API-key path only; on the
   * session-token path the token's signed scope wins server-side).
   */
  endUserId?: string;
}

/**
 * A stateful chat conversation that threads the server-issued `sessionId`
 * across turns, so follow-up questions keep context — you never touch the id.
 *
 * ```ts
 * const chat = client.conversation();
 * await chat.send("How much did I spend at Acme in Q1?");
 * await chat.send("And the biggest invoice?"); // remembers Acme / Q1
 * await chat.delete();                          // end it server-side
 * ```
 *
 * A turn that carries a stale session (24h idle TTL, or after `reset`) fails
 * with the API's 404 `CHAT_SESSION_NOT_FOUND`; catch it, call `reset()`, and
 * resend to continue in a fresh conversation.
 */
export class GeminaChatConversation {
  private currentSessionId: string | undefined;

  constructor(
    private readonly chat: ChatApi,
    private readonly endUserId?: string,
  ) {}

  /** The current conversation id — `undefined` before the first turn or after a reset. */
  get sessionId(): string | undefined {
    return this.currentSessionId;
  }

  /** Send one turn; its answer continues this conversation. */
  async send(message: string): Promise<ChatQueryOutDTO> {
    const sessionId = this.currentSessionId;
    const result = await this.chat.chatQuery({
      chatQueryInDTO: { message, endUserId: this.endUserId, ...(sessionId ? { sessionId } : {}) },
    });
    this.currentSessionId = result.sessionId ?? this.currentSessionId;
    return result;
  }

  /** Forget the conversation locally; the next `send` starts a new one. */
  reset(): void {
    this.currentSessionId = undefined;
  }

  /**
   * End the conversation: delete it server-side (mirrors a "New chat" action)
   * and forget it locally. No-op if no turn has been sent yet.
   */
  async delete(): Promise<void> {
    const sessionId = this.currentSessionId;
    this.currentSessionId = undefined;
    if (sessionId !== undefined) {
      await this.chat.deleteChatSession({ sessionId });
    }
  }
}

/**
 * Convenience facade over the generated Gemina API client.
 *
 * ```ts
 * const client = new GeminaClient("YOUR_API_KEY");
 * const result = await client.processDocument(file, ["invoice_headers"]);
 * ```
 *
 * The full generated surface stays available through the lazy group
 * accessors (`client.documents`, `client.retrieval`, ...).
 */
export class GeminaClient {
  /** The generated `Configuration` used by every API group. */
  readonly configuration: Configuration;

  private readonly apiOverrides: GeminaClientApis;
  private readonly apiCache: GeminaClientApis = {};

  /**
   * @param apiKey  Gemina API key, sent as the `X-API-Key` header.
   * @param baseUrl API base URL (default `https://api.gemina.co`).
   * @param options Optional fetch/headers/middleware overrides and test hooks.
   */
  constructor(apiKey: string, baseUrl: string = DEFAULT_BASE_URL, options: GeminaClientOptions = {}) {
    this.configuration =
      options.configuration ??
      new Configuration({
        basePath: normalizeBaseUrl(baseUrl),
        apiKey,
        headers: options.headers,
        fetchApi: options.fetchApi,
        middleware: options.middleware,
      });
    this.apiOverrides = options.apis ?? {};
  }

  /**
   * Build a client authenticated with a short-lived session token
   * (`OAuth2PasswordBearer` bearer scheme) instead of an API key. Use this
   * in browser/session contexts — never ship the API key to a browser.
   *
   * The factory sends whatever bearer token it is given. A retrieval token
   * from `sessions` does not reach the `webhooks` group, which needs the
   * account-login JWT (the token the console signs in with).
   */
  static withSessionToken(
    token: string,
    baseUrl: string = DEFAULT_BASE_URL,
    options: GeminaClientOptions = {},
  ): GeminaClient {
    // The generated client places the accessToken value VERBATIM in the
    // Authorization header (the oauth2 template adds no scheme prefix), so
    // supply the full "Bearer <token>" header value here.
    const headerValue = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
    const configuration =
      options.configuration ??
      new Configuration({
        basePath: normalizeBaseUrl(baseUrl),
        accessToken: headerValue,
        headers: options.headers,
        fetchApi: options.fetchApi,
        middleware: options.middleware,
      });
    return new GeminaClient('', baseUrl, { ...options, configuration });
  }

  // --- Lazy generated API group accessors (full surface, zero wrapping) ---

  get documents(): DocumentApi {
    return (this.apiCache.documents ??=
      this.apiOverrides.documents ?? new DocumentApi(this.configuration));
  }

  get retrieval(): RetrievalApi {
    return (this.apiCache.retrieval ??=
      this.apiOverrides.retrieval ?? new RetrievalApi(this.configuration));
  }

  get chat(): ChatApi {
    return (this.apiCache.chat ??= this.apiOverrides.chat ?? new ChatApi(this.configuration));
  }

  get templates(): TemplatesApi {
    return (this.apiCache.templates ??=
      this.apiOverrides.templates ?? new TemplatesApi(this.configuration));
  }

  get files(): FilesApi {
    return (this.apiCache.files ??= this.apiOverrides.files ?? new FilesApi(this.configuration));
  }

  get fileTag(): FileTagApi {
    return (this.apiCache.fileTag ??=
      this.apiOverrides.fileTag ?? new FileTagApi(this.configuration));
  }

  get sessions(): SessionsApi {
    return (this.apiCache.sessions ??=
      this.apiOverrides.sessions ?? new SessionsApi(this.configuration));
  }

  get subscriptions(): SubscriptionsApi {
    return (this.apiCache.subscriptions ??=
      this.apiOverrides.subscriptions ?? new SubscriptionsApi(this.configuration));
  }

  get billing(): BillingApi {
    return (this.apiCache.billing ??=
      this.apiOverrides.billing ?? new BillingApi(this.configuration));
  }

  /**
   * Webhook endpoints and their delivery log. These routes need the
   * account-login token (build the client with {@link GeminaClient.withSessionToken});
   * an API key is refused.
   */
  get webhooks(): WebhooksApi {
    return (this.apiCache.webhooks ??=
      this.apiOverrides.webhooks ?? new WebhooksApi(this.configuration));
  }

  // --- Stateful chat convenience ---

  /**
   * Start a stateful chat {@link GeminaChatConversation} that threads the
   * conversation `sessionId` across turns for you, so follow-up questions keep
   * context. The full one-shot surface stays on `client.chat`.
   */
  conversation(options: ConversationOptions = {}): GeminaChatConversation {
    return new GeminaChatConversation(this.chat, options.endUserId);
  }

  // --- The headline one-call flow ---

  /**
   * Submit a document via the async endpoints, poll with exponential
   * backoff until processing reaches a terminal status, and return the
   * typed result.
   *
   * The submit is {@link GeminaClient.submitDocument}, with its rules for
   * the response: the API's failed envelope (`status: "failed"` with an
   * `errors` list of objects, any HTTP status: a 409 conflict, a 401, a 429,
   * a 200) throws {@link GeminaProcessingError} with the response's
   * `httpStatus` and `responseBody`; a 2xx body that is not a JSON object,
   * says `failed` without that list, can't be read by the result model, or
   * is non-terminal without `meta.correlationId` throws {@link GeminaError}
   * (malformed). A non-terminal result is then polled:
   *
   * - `success`, `partial`, `empty` → returns the result (check `status`).
   * - `failed` → throws {@link GeminaProcessingError} (carries the result).
   * - The API's lookup failure (a 404 whose `errors` hold
   *   `CORRELATION_NOT_FOUND_ERROR`) or its rejection of the API key (a 403
   *   with `ACCESS_DENIED_ERROR` or `IP_NOT_ALLOWED`) → rethrows that
   *   `ResponseError` at once.
   * - Deadline exceeded → throws {@link GeminaTimeoutError} (carries
   *   `correlationId` so you can resume polling yourself, with
   *   {@link GeminaClient.waitForProcessingResult}).
   * - Transient poll errors (connection blips, 5xx without a result body,
   *   the failed envelope with `meta: null` such as a 401 or 429) are
   *   retried on the same backoff/deadline; after 3 consecutive failures
   *   the last error is rethrown unchanged. Submit errors are never
   *   retried.
   *
   * @param source          A `Blob`/`File`, or `{ url }` for a web document.
   * @param extractionTypes Non-empty list of extraction types to run. Typed as
   *                        `UploadExtractionTypeEnum`, which is the upload
   *                        endpoints' own enum -- it omits `filetag`, which the
   *                        API rejects here (FileTag has its own endpoints).
   * @param options         Endpoint form fields + polling knobs.
   */
  async processDocument(
    source: DocumentSource,
    extractionTypes: UploadExtractionTypeEnum[],
    options: ProcessDocumentOptions = {},
  ): Promise<DocumentProcessingResultOutDTO> {
    const submitted = await this.submitDocument(source, extractionTypes, options);
    if (isTerminal(submitted.status)) {
      return submitted; // success, partial or empty: submitDocument threw for failed
    }
    // submitDocument returns a non-terminal result only with a correlation id.
    return this.pollUntilTerminal(submitted.meta.correlationId!, options, submitted);
  }

  /**
   * Submit a document once and return the accepted result without waiting,
   * so you can save `meta.correlationId` before you read the result yourself
   * (`client.documents.getDocumentProcessingResultByCorrelationId`). The
   * request is exactly `processDocument`'s: the same endpoints, encoding and
   * options, minus the polling knobs. It makes one submission, subject to the
   * fetch implementation's own retry behaviour, and never polls.
   *
   * - `success`, `partial`, `empty` → returned as is.
   * - Any other status (`pending`, `in_process`, or one this SDK doesn't
   *   know) → returned when it carries `meta.correlationId`; without one it
   *   throws {@link GeminaError} (malformed server response).
   * - The API's failed envelope (`status: "failed"` with an `errors` list of
   *   objects), whatever the HTTP status → throws
   *   {@link GeminaProcessingError} carrying the result. An envelope on an
   *   HTTP error that the result model can't read (`data.extractions` not a
   *   list, say) → throws {@link GeminaError} (malformed), its `cause` the
   *   reader's `TypeError`.
   * - Any other non-2xx response → the generated `ResponseError`. The helper
   *   has read its body, so its `response` is a buffered copy with the same
   *   status, statusText, headers and body.
   * - A 2xx whose body can't be read (cut off, aborted, or failed by a
   *   custom `fetchApi`'s stream) → the generated `ResponseError` for that
   *   response, so its status and headers (`Location`) stay readable, with
   *   the read failure as its `cause`.
   * - A 2xx body that is not a JSON object, or says `failed` without an
   *   `errors` list of objects → throws {@link GeminaError} (malformed).
   *
   * The helper's errors carry the response's `httpStatus` and exact
   * `responseBody`. An injected `DocumentApi` is called as it is; when it
   * returns only a result, those two stay `undefined`.
   *
   * @param source          A `Blob`/`File`, or `{ url }` for a web document.
   * @param extractionTypes Non-empty list of extraction types to run.
   * @param options         The endpoint form fields.
   */
  async submitDocument(
    source: DocumentSource,
    extractionTypes: UploadExtractionTypeEnum[],
    options: SubmitDocumentOptions = {},
  ): Promise<DocumentProcessingResultOutDTO> {
    // On the SDK's own transport each submit gets its own capture of the
    // response, so the rules below read the body exactly as received.
    const capture = this.apiOverrides.documents === undefined ? new SubmitResponseCapture(this.configuration) : undefined;
    const documents = capture ?? this.documents;

    let submitted: DocumentProcessingResultOutDTO;
    try {
      submitted = await this.postDocument(documents, source, extractionTypes, options);
    } catch (error) {
      throw await submitFailure(error);
    }
    return acceptSubmission(submitted, capture?.response);
  }

  /**
   * `submitDocument`'s one POST (and so `processDocument`'s): checks the
   * arguments and sends the document through the typed generated method of
   * `documents`, with the helper's encoding. Errors pass through as the
   * generated client raised them; `submitDocument` maps the response.
   */
  private async postDocument(
    documents: DocumentApi,
    source: DocumentSource,
    extractionTypes: UploadExtractionTypeEnum[],
    options: SubmitDocumentOptions,
  ): Promise<DocumentProcessingResultOutDTO> {
    if (!Array.isArray(extractionTypes) || extractionTypes.length === 0) {
      throw new GeminaError('extractionTypes must be a non-empty array');
    }

    const externalId = options.externalId ?? generateExternalId();
    if (typeof Blob !== 'undefined' && source instanceof Blob) {
      return documents.createDocumentProcessingRequest(
        {
          file: await normalizeBlobSource(source),
          externalId,
          extractionTypes,
          templateId: options.templateId,
          modelType: options.modelType,
          thinking: options.thinking,
          evaluation: options.evaluation,
          correction: options.correction,
          includeCoordinates: options.includeCoordinates,
          endUserId: options.endUserId,
        },
        sendExtractionTypesAsSeparateParts(extractionTypes),
      );
    }
    if (
      typeof source === 'object' &&
      source !== null &&
      'url' in source &&
      typeof source.url === 'string'
    ) {
      return documents.createWebDocumentProcessingRequest({
        webDocumentUploadInDTO: {
          url: source.url,
          externalId,
          extractionTypes,
          templateId: options.templateId,
          modelType: options.modelType,
          thinking: options.thinking,
          evaluation: options.evaluation,
          correction: options.correction,
          includeCoordinates: options.includeCoordinates,
          endUserId: options.endUserId,
        },
      });
    }
    throw new GeminaError(
      'Unsupported document source: pass a Blob/File or { url: "https://..." }. ' +
        'In Node, convert a Buffer with new Blob([buf]).',
    );
  }

  /**
   * Add extraction types to a document Gemina already stores, then poll until
   * terminal and return the typed result — the add-on twin of
   * `processDocument` for a document you uploaded earlier (via
   * `processDocument`, FileTag, or an MCP tool), addressed by its id. No file
   * is re-uploaded; the stored document is re-extracted with the new
   * `extractionTypes`. Billing and page limits apply per added type exactly as
   * on an upload.
   *
   * @param documentId      The stored document's id (from a prior upload's
   *                        `meta.documentId`, a FileTag result, or
   *                        `client.documents.getDocument(...)`).
   * @param extractionTypes Non-empty list of types to add.
   * @param options         Per-extraction options + polling knobs.
   * @throws GeminaProcessingError on terminal `failed`.
   * @throws GeminaTimeoutError    on the deadline; `.correlationId` resumes polling.
   * @throws ResponseError         if the add-on request itself is rejected —
   *   404 (unknown document), 409 (type already present), 410 (content purged),
   *   422 (`custom_template` without `templateId`), 429 (out of credits / over quota). Not retried.
   *   Also, at once, the poll's lookup 404 (`CORRELATION_NOT_FOUND_ERROR`) and
   *   its 403 for a rejected API key (`ACCESS_DENIED_ERROR`, `IP_NOT_ALLOWED`).
   */
  async addExtractionsAndWait(
    documentId: string,
    extractionTypes: UploadExtractionTypeEnum[],
    options: AddExtractionsOptions = {},
  ): Promise<DocumentProcessingResultOutDTO> {
    if (!Array.isArray(extractionTypes) || extractionTypes.length === 0) {
      throw new GeminaError('extractionTypes must be a non-empty array');
    }
    // The add-on POST dispatches async work; it never returns a terminal
    // `failed` processing result inline. Every error here is an endpoint
    // rejection (404/409/410/422/429) — let the ResponseError propagate
    // unchanged rather than misreading a generic error envelope (which also
    // carries status: "failed") as a processing failure.
    const submitted: DocumentAddExtractionsOutDTO = await this.documents.addDocumentExtractions({
      documentId,
      addExtractionsInDTO: {
        extractionTypes,
        templateId: options.templateId,
        modelType: options.modelType,
        thinking: options.thinking,
        evaluation: options.evaluation,
        correction: options.correction,
        includeCoordinates: options.includeCoordinates,
      },
    });
    // The add-on's pollCorrelationId is the document's owning correlation, so
    // the existing results endpoint and poll loop apply unchanged.
    return this.pollUntilTerminal(submitted.pollCorrelationId, options);
  }

  /**
   * Wait on a processing request you submitted earlier (its saved
   * `meta.correlationId`, from {@link GeminaClient.submitDocument} or a
   * {@link GeminaTimeoutError}) and return the typed result. Nothing is
   * submitted: this is `processDocument`'s poll, from a fresh deadline.
   *
   * The first `GET /v1/documents/results/{correlationId}` comes after the
   * first wait; waits start at `initialIntervalSeconds` and grow x1.5 up to
   * `maxIntervalSeconds`, each jittered by a factor in [0.8, 1.2].
   *
   * - `success`, `partial`, `empty` → returns the result (check `status`).
   * - `failed` → throws {@link GeminaProcessingError} carrying the result;
   *   also when served as an HTTP error whose body is that result, with
   *   `meta` an object.
   * - The API's lookup failure (a 404 whose `errors` hold
   *   `CORRELATION_NOT_FOUND_ERROR`: the id is unknown, or belongs to
   *   another API key) or its rejection of the API key (a 403 with
   *   `ACCESS_DENIED_ERROR`: revoked, unknown or not allowed; or
   *   `IP_NOT_ALLOWED`) → rethrows that `ResponseError` at once, before the
   *   deadline check.
   * - Deadline exceeded → throws {@link GeminaTimeoutError} with
   *   `correlationId` and the last polled result (`undefined` if no poll
   *   succeeded). Each wait is cut to the time left, no request is sent
   *   after the deadline, and a request still running then is aborted; a
   *   failed request that ends past the deadline is this timeout too.
   * - Transient poll errors (a connection blip, a 5xx without a result
   *   body, the API's failed envelope with `meta: null` such as a 401 or
   *   429, a `failed` body the result model can't read) are retried on the
   *   same schedule; after 3 consecutive failures the last error is
   *   rethrown unchanged.
   *
   * @param correlationId The request's correlation id.
   * @param options       Polling knobs.
   * @throws GeminaError on an empty `correlationId`, before any request.
   */
  async waitForProcessingResult(
    correlationId: string,
    options: PollingOptions = {},
  ): Promise<DocumentProcessingResultOutDTO> {
    if (typeof correlationId !== 'string' || correlationId === '') {
      throw new GeminaError('correlationId must be a non-empty string');
    }
    return this.pollUntilTerminal(correlationId, options);
  }

  /**
   * Wait until one document is searchable, and return the query meta that
   * says so. The scope is exact: the document's `externalId` and the end user
   * it was uploaded with (the submit's `endUserId`; document submits take an
   * API key, so the end user comes from the request). Pass that end user as
   * `options.endUserId`; leave it out only on a client whose session token is
   * pinned to that end user, which then supplies it on the query. A document
   * uploaded without an end user is never reported ready, and a scope that
   * matches no document reads `preparing` until the timeout.
   *
   * Each poll is one `retrieval.retrievalQuery` with
   * `{ mode: 'structured', limit: 1, filters: { externalId, endUserId } }`,
   * counted against the retrieval rate limit, on the same schedule as
   * {@link GeminaClient.waitForProcessingResult} (first query after the first
   * wait). On `meta.indexingState`:
   * - `ready` → returns the meta;
   * - `preparing` → waits and queries again;
   * - `unavailable` → throws {@link GeminaIndexingError} (`unavailable`) at
   *   once: readiness failed for that scope (a failed extraction, no
   *   indexable content, or indexing skipped) and it will not become ready;
   *   ordinary search over results already indexed may still work;
   * - missing → throws it (`no_state`) at once: the query wasn't an exact
   *   scope, so pass `endUserId` or use a pinned session token;
   * - any other value → throws it (`unknown_state`) at once.
   * A response with no `meta` at all, or a JSON `null` body, throws
   * {@link GeminaError} (malformed server response) at once. Deadline exceeded → throws it (`timeout`)
   * with the last meta. Query errors are retried like poll errors: after 3
   * consecutive failures (a 429, say) the last is rethrown unchanged.
   *
   * @param externalId The document's `externalId`, exactly as submitted.
   * @param options    `endUserId` and polling knobs.
   * @throws GeminaError on an empty `externalId`, before any request.
   */
  async waitForIndexingReady(
    externalId: string,
    options: IndexingWaitOptions = {},
  ): Promise<QueryMetaDTO> {
    if (typeof externalId !== 'string' || externalId === '') {
      throw new GeminaError('externalId must be a non-empty string');
    }
    const { endUserId } = options;
    const scope = indexingScope(externalId, endUserId);
    const fail = (reason: GeminaIndexingReason, message: string, meta?: QueryMetaDTO) =>
      new GeminaIndexingError(reason, message, externalId, endUserId, meta);

    const response = await pollUntil<RetrievalQueryOutDTO>(options, {
      poll: (signal) =>
        this.retrieval.retrievalQuery(
          {
            retrievalQueryInDTO: {
              mode: 'structured',
              limit: 1,
              filters: endUserId === undefined ? { externalId } : { externalId, endUserId },
            },
          },
          { signal },
        ),
      isDone: (response) => {
        // The generated reader leaves a missing `meta` undefined and a JSON
        // `null` body null. Decided here, not in `poll`, so it ends the wait
        // at once.
        const meta = response?.meta;
        if (meta == null) {
          throw new GeminaError('Malformed server response: the retrieval query response has no meta');
        }
        switch (meta.indexingState) {
          case 'ready':
            return true;
          case 'preparing':
            return false;
          case 'unavailable':
            throw fail(
              'unavailable',
              `Indexing is unavailable for ${scope}: its extraction failed, it has no indexable content, ` +
                'or indexing was skipped. It will not become ready.',
              meta,
            );
          case undefined:
          case null:
            throw fail(
              'no_state',
              `The API reported no indexing state for ${scope}. Readiness is reported only for an exact ` +
                'externalId with an end user: pass endUserId, or use a session token pinned to an end user.',
              meta,
            );
          default:
            throw fail(
              'unknown_state',
              `Unknown indexing state "${String(meta.indexingState)}" for ${scope}; this SDK version does not know it.`,
              meta,
            );
        }
      },
      timeoutError: (last, timeoutSeconds) =>
        fail(
          'timeout',
          `Timed out after ${timeoutSeconds}s waiting for ${scope} to be ready to search ` +
            `(last state: ${last?.meta.indexingState ?? 'none'}). A scope that matches no document stays "preparing".`,
          last?.meta,
        ),
    });
    return response.meta;
  }

  /**
   * Polls `GET /v1/documents/results/{correlationId}` until a terminal
   * status. Shared by `processDocument`, `addExtractionsAndWait` and
   * `waitForProcessingResult`. `initialResult` seeds the timeout error's
   * `lastResult` (the submit result for `processDocument`).
   */
  private async pollUntilTerminal(
    correlationId: string,
    options: PollingOptions,
    initialResult?: DocumentProcessingResultOutDTO,
  ): Promise<DocumentProcessingResultOutDTO> {
    const result = await pollUntil<DocumentProcessingResultOutDTO>(
      options,
      {
        // HTTP 202 and 200 both carry the result body.
        poll: (signal) => this.documents.getDocumentProcessingResultByCorrelationId({ correlationId }, { signal }),
        isDone: (polled) => isTerminal(polled.status),
        // A final poll failure (the lookup 404, the rejected key's 403) and
        // a terminal `failed` delivered as an HTTP error body end the wait at
        // once — not transient.
        terminalFailure: resultPollFailure,
        timeoutError: (lastResult) => new GeminaTimeoutError(correlationId, lastResult),
      },
      initialResult,
    );
    return finalizeTerminal(result);
  }
}

/** One wait's poll, its terminal decision and its errors, for {@link pollUntil}. */
interface PollSteps<T> {
  /**
   * One attempt (a request), aborted by `signal` when the deadline passes.
   * Its errors, the abort among them, are poll failures. The loop also
   * stops waiting for it at the deadline, so a step before the request
   * (the credential provider, say) can't hold the wait past it, nor can
   * `terminalFailure`'s reading of its failure.
   */
  poll: (signal: AbortSignal) => Promise<T>;
  /** Whether `value` ends the wait; throws to end it with an error. */
  isDone: (value: T) => boolean;
  /**
   * The error to throw now for a poll failure, or `undefined` when it is
   * transient. Part of the attempt: the deadline bounds it (an error body
   * still arriving, say) as it bounds `poll`.
   */
  terminalFailure?: (error: unknown) => Promise<unknown>;
  /** The error for a passed deadline, given the last value seen and the resolved `timeoutSeconds`. */
  timeoutError: (last: T | undefined, timeoutSeconds: number) => Error;
}

/**
 * The polling schedule every wait shares (contract §2): wait (starting at
 * `initialIntervalSeconds` capped at `maxIntervalSeconds`, x1.5 per attempt,
 * jittered by [0.8, 1.2]), then poll, until `isDone` or the deadline. Each
 * wait is cut to the time left; once none is left, before a wait or a poll,
 * `timeoutError` is thrown, so no request is sent after the deadline, and a
 * poll still running at the deadline, or the reading of its failure, is
 * aborted and no longer waited for: the wait ends with `timeoutError` then,
 * even if the poll never settles (a credential provider that hangs, or an
 * error body that never ends, say). A poll failure that
 * `terminalFailure` doesn't claim is transient: past the deadline it is
 * `timeoutError`, before it the schedule goes on, and after 3 consecutive
 * ones the last is rethrown unchanged; any successful poll resets the
 * count.
 */
async function pollUntil<T>(options: PollingOptions, steps: PollSteps<T>, initial?: T): Promise<T> {
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const initialIntervalSeconds = options.initialIntervalSeconds ?? DEFAULT_INITIAL_INTERVAL_SECONDS;
  const maxIntervalSeconds = options.maxIntervalSeconds ?? DEFAULT_MAX_INTERVAL_SECONDS;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const random = options.random ?? Math.random;

  const startedAt = performance.now();
  // Elapsed time is the real time plus any part of a wait the clock didn't
  // see pass: an injected sleepFn may return at once, and its waits still
  // count, so a wait cut to the time left always ends at the deadline.
  let unseenWaitSeconds = 0;
  const remainingSeconds = () =>
    timeoutSeconds - ((performance.now() - startedAt) / 1000 + unseenWaitSeconds);
  let nominalInterval = Math.min(initialIntervalSeconds, maxIntervalSeconds);
  let last = initial;
  let consecutivePollFailures = 0;

  for (;;) {
    let remaining = remainingSeconds();
    if (remaining <= 0) {
      throw steps.timeoutError(last, timeoutSeconds);
    }
    const wait = Math.min(nominalInterval * (JITTER_MIN + JITTER_SPAN * random()), remaining);
    const sleptAt = performance.now();
    await sleepFn(wait);
    unseenWaitSeconds += Math.max(0, wait - (performance.now() - sleptAt) / 1000);
    nominalInterval = Math.min(nominalInterval * BACKOFF_MULTIPLIER, maxIntervalSeconds);

    remaining = remainingSeconds();
    if (remaining <= 0) {
      throw steps.timeoutError(last, timeoutSeconds);
    }

    let outcome: PollOutcome<T>;
    try {
      const delayMs = abortDelayMs(remaining);
      outcome = await settledBy(() => pollOnce(steps, AbortSignal.timeout(delayMs)), delayMs);
    } catch (error) {
      // The deadline, or `terminalFailure` itself failing: `pollOnce`
      // returns the poll's own failures.
      throw error === POLL_DEADLINE ? steps.timeoutError(last, timeoutSeconds) : error;
    }

    if (outcome.ok) {
      consecutivePollFailures = 0;
      last = outcome.value;
      if (steps.isDone(outcome.value)) {
        return outcome.value;
      }
      continue;
    }
    if (outcome.terminal !== undefined) {
      throw outcome.terminal;
    }
    // A failure that ends past the deadline (the request aborted at it,
    // say) is the timeout, whatever the count.
    if (remainingSeconds() <= 0) {
      throw steps.timeoutError(last, timeoutSeconds);
    }
    // Transient poll failure (connection error / 5xx with a non-result
    // body): keep polling on the same backoff schedule and overall
    // deadline. After MAX_CONSECUTIVE_POLL_FAILURES in a row, rethrow
    // unchanged.
    consecutivePollFailures += 1;
    if (consecutivePollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
      throw outcome.error;
    }
  }
}

/** One poll's outcome: its value, or its failure and what `terminalFailure` made of it. */
type PollOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown; terminal: unknown };

/**
 * One attempt for {@link pollUntil}: the poll and, when it fails, the
 * reading of that failure (the error body, say), together, so that one
 * deadline bounds both.
 */
async function pollOnce<T>(steps: PollSteps<T>, signal: AbortSignal): Promise<PollOutcome<T>> {
  try {
    return { ok: true, value: await steps.poll(signal) };
  } catch (error) {
    const terminal = steps.terminalFailure === undefined ? undefined : await steps.terminalFailure(error);
    return { ok: false, error, terminal };
  }
}

/** What {@link settledBy} rejects with when the poll is still running at the deadline. */
const POLL_DEADLINE: unique symbol = Symbol('poll deadline');

/**
 * The outcome of `poll()`, or a rejection with {@link POLL_DEADLINE} once
 * `delayMs` passes first. The deadline is armed before `poll` is called, so
 * time `poll` spends before it returns its promise (a credential provider's
 * synchronous work, say) counts toward it. A poll that loses keeps running
 * unobserved: its later rejection (the abort, usually) is handled here, so it
 * is never reported as unhandled.
 */
async function settledBy<T>(poll: () => Promise<T>, delayMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(POLL_DEADLINE), delayMs);
  });
  try {
    const attempt = poll();
    attempt.catch(() => undefined);
    return await Promise.race([attempt, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The largest delay a Node timer keeps; a longer one fires after 1 ms instead. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * `seconds` as an `AbortSignal.timeout` delay: whole milliseconds (Node
 * refuses a fraction), rounded up so the abort never comes before the
 * deadline, and at most the longest delay a timer keeps.
 */
function abortDelayMs(seconds: number): number {
  return Math.min(Math.ceil(seconds * 1000), MAX_TIMER_DELAY_MS);
}

/** The scope a readiness wait names in its errors. */
function indexingScope(externalId: string, endUserId: string | undefined): string {
  return endUserId === undefined
    ? `externalId "${externalId}" (end user from the pinned session token)`
    : `externalId "${externalId}", endUserId "${endUserId}"`;
}

function finalizeTerminal(
  result: DocumentProcessingResultOutDTO,
): DocumentProcessingResultOutDTO {
  if (result.status === ResponseStatus.Failed) {
    throw new GeminaProcessingError(result);
  }
  return result;
}

/**
 * The generated upload sends a list form field as ONE comma-joined part
 * (`extraction_types=ocr,invoice_headers`), but the API reads one
 * `extraction_types` part per value and rejects the joined string with a 422.
 * This request override replaces that field in the generated `FormData` with
 * one part per value of the caller's list. It never splits the joined string:
 * a single malformed value such as `"ocr,invoice_headers"` must reach the API
 * as one part and be rejected, not become two paid extractions. It also stays
 * correct if the generated code ever sends one part per value itself.
 * Everything else (auth header, file part, middleware, response handling)
 * stays on the generated request path.
 */
function sendExtractionTypesAsSeparateParts(
  extractionTypes: readonly UploadExtractionTypeEnum[],
): InitOverrideFunction {
  return async ({ init }) => {
    const body: unknown = init.body;
    if (!isFormDataLike(body)) {
      throw new GeminaError(
        'Internal error: the generated document upload did not build a FormData body',
      );
    }
    body.delete('extraction_types');
    for (const extractionType of extractionTypes) {
      body.append('extraction_types', extractionType);
    }
    return { body: init.body };
  };
}

/**
 * Checked by shape, not `instanceof FormData`: a FormData built in another JS
 * realm (an iframe, a vm context) has a different constructor but is just as
 * valid a body. These two methods are all the override uses.
 */
function isFormDataLike(body: unknown): body is Pick<FormData, 'append' | 'delete'> {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as FormData).append === 'function' &&
    typeof (body as FormData).delete === 'function'
  );
}

/**
 * The error a failed submit stands for, in `submitDocument` and so in
 * `processDocument` (contract §2 rule 1): a `ResponseError` whose body is the
 * API's failed envelope becomes {@link GeminaProcessingError}, with the
 * response's status and body; any other error is returned as it is (a
 * `ResponseError` with its `response` now the buffered copy `readErrorBody`
 * leaves). Callers `throw` whatever comes back.
 */
async function submitFailure(error: unknown): Promise<unknown> {
  if (!(error instanceof ResponseError)) {
    return error;
  }
  const body = await readErrorBody(error);
  return (body === undefined ? undefined : failedEnvelopeError({ status: error.response.status, body })) ?? error;
}

/**
 * The result poll's reading of an error (contract §2 step 4a), for
 * `terminalFailure`: the error that ends the wait now, or `undefined` for a
 * transient failure. In order:
 * - a `GeminaProcessingError` the poll itself threw (an injected
 *   `DocumentApi` or a middleware that already classified the answer) →
 *   that error, unchanged: it is terminal, as it was in 0.18.0;
 * - a final poll failure ({@link isFinalPollFailure}: the lookup 404 or the
 *   rejected API key's 403) → `error` itself, the native `ResponseError`;
 * - a terminally-failed document, which the API reports as an HTTP error
 *   (500, or the failure's own status) whose body IS a
 *   `DocumentProcessingResultOutDTO` with `status: "failed"` and `meta` a
 *   JSON object → the `GeminaProcessingError` carrying the parsed result;
 * - anything else → `undefined`: the API's envelope with `meta: null` (a 401
 *   or 429 while polling), a 404 without the envelope (a proxy, say), and a
 *   `failed` body the result model can't read.
 * A `ResponseError` that comes back or is rethrown later is the same object,
 * its `response` now the buffered copy `readErrorBody` leaves.
 */
async function resultPollFailure(error: unknown): Promise<ResponseError | GeminaProcessingError | undefined> {
  if (error instanceof GeminaProcessingError) {
    return error;
  }
  if (!(error instanceof ResponseError)) {
    return undefined;
  }
  const body = await readErrorBody(error);
  const json = body === undefined ? undefined : parseJsonObject(body);
  if (json === undefined) {
    return undefined;
  }
  if (isFinalPollFailure(error.response.status, json)) {
    return error;
  }
  if (json.status !== ResponseStatus.Failed || !isJsonObject(json.meta)) {
    return undefined; // not a processing result
  }
  const read = readResult(json);
  return read.ok ? new GeminaProcessingError(read.result) : undefined;
}

/**
 * The poll's final failures: per HTTP status, the error codes of the API's
 * failed envelope that end the wait at once, by policy.
 */
const FINAL_POLL_FAILURE_CODES: Readonly<Record<number, readonly string[]>> = {
  // The correlation is missing or not the caller's. The first one ends the
  // wait: an accepted correlation is already in the primary database the
  // API reads, and the wait doesn't poll on in the hope that another key
  // (an API key provider is called on every poll) reaches it.
  404: ['CORRELATION_NOT_FOUND_ERROR'],
  // The API key is rejected (revoked, unknown or the console's, or its user
  // disabled or unverified), or the source IP is outside its allowlist. The
  // first one ends the wait, also with an API key provider, which is called
  // on every poll: the wait doesn't poll on in the hope the key changes.
  403: ['ACCESS_DENIED_ERROR', 'IP_NOT_ALLOWED'],
};

/**
 * Whether an error response is a final poll failure: `json`'s `errors` list
 * holds an object whose `error_code` is one of `status`'s
 * {@link FINAL_POLL_FAILURE_CODES}. Both envelopes carry a `meta` object (the
 * 403's all nulls), so they would otherwise read as a failed result. The same
 * status under another code (a failed result replayed with its own status)
 * or without the envelope (a proxy's page) is not one.
 */
function isFinalPollFailure(status: number, json: Record<string, unknown>): boolean {
  const codes = FINAL_POLL_FAILURE_CODES[status];
  return (
    codes !== undefined &&
    Array.isArray(json.errors) &&
    json.errors.some(
      (entry) => isJsonObject(entry) && typeof entry.error_code === 'string' && codes.includes(entry.error_code),
    )
  );
}

/**
 * The body of `error`'s response as text, or `undefined` when it can't be
 * read; the caller then keeps `error`, which still carries the status and
 * headers. The body is read once, from the response itself, and
 * `error.response` becomes the buffered copy `readBodyOnce` returns, so the
 * `ResponseError` a caller rethrows is the same object with a readable body.
 * The body may have been read already (by an injected `DocumentApi` or a
 * custom `fetchApi`, say): `error` is then left exactly as it is.
 */
async function readErrorBody(error: ResponseError): Promise<string | undefined> {
  if (error.response.bodyUsed) {
    return undefined;
  }
  const read = await readBodyOnce(error.response);
  error.response = read.response;
  return read.ok ? read.text : undefined;
}

/**
 * `response`'s body read once, with a copy of `response` to hand on in its
 * place: same status, statusText and headers, and a body that reads back the
 * same bytes. Nothing is cloned: `fetchApi` may be node-fetch, whose clone
 * is a pair of piped streams with bounded buffers, so reading a clone while
 * the original stays unread stalls once that buffer fills (a large 422,
 * say). A body that fails mid-read (a broken connection, an aborted or
 * timed-out request, or whatever error a custom `fetchApi`'s stream fails
 * with) gives `ok: false`, and the copy's body fails with that same error, so
 * the failure stays observable on the response. Only the read is guarded.
 * The copy also keeps the final `url`, `redirected` and `type`, which a
 * constructed `Response` can't take in its init, and the original `headers`
 * object itself, since rebuilding it can merge repeated headers
 * (node-fetch joins two `Set-Cookie` values into one).
 */
async function readBodyOnce(
  response: Response,
): Promise<{ ok: true; text: string; response: Response } | { ok: false; failure: unknown; response: Response }> {
  if (response.body === null) {
    return { ok: true, text: '', response }; // no body: nothing to read, and still readable
  }
  const init: ResponseInit = { status: response.status, statusText: response.statusText, headers: response.headers };
  let bytes: ArrayBuffer;
  try {
    bytes = await response.arrayBuffer();
  } catch (failure) {
    const failing = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(failure);
      },
    });
    return { ok: false, failure, response: keepOrigin(new Response(failing, init), response) };
  }
  // A standard Fetch Response, whatever fetchApi returned: a library's own
  // response class may read its constructor arguments differently, and its
  // extra API (node-fetch's buffer(), a Node-stream body) is not part of the
  // SDK's contract. A null-body status refuses any body, even an empty one;
  // any other status keeps an empty body readable, as the original was.
  const copy = keepOrigin(new Response(NULL_BODY_STATUSES.has(response.status) ? null : bytes, init), response);
  return { ok: true, text: new TextDecoder().decode(bytes), response: copy };
}

/** The statuses whose response must have a null body (Fetch standard). */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 103, 204, 205, 304]);

/**
 * `copy` with `original`'s `headers` object and its final `url`,
 * `redirected` and `type`, which `new Response` rebuilds or sets to defaults.
 */
function keepOrigin(copy: Response, original: Response): Response {
  return Object.defineProperties(copy, {
    headers: { value: original.headers },
    url: { value: original.url },
    redirected: { value: original.redirected },
    type: { value: original.type },
  });
}

/**
 * The SDK's own `DocumentApi` for one `submitDocument` submit (and so one
 * `processDocument` submit): the generated submit calls, which also record
 * the 2xx response they read. The status is known before anything is read.
 * A non-2xx never gets here: the generated client raises its `ResponseError`
 * with the body untouched, and the helper reads it. A 2xx body is read once
 * (`readBodyOnce`) and the generated reader parses the buffered copy. A body
 * that is not a JSON object is refused before that reader runs, as the
 * malformed-response `GeminaError`, since there is no result in it; so is
 * one the reader can't read (its `TypeError` the `cause`): no model error
 * leaves the helper. A 2xx body that can't be read raises the generated
 * `ResponseError` for the response, its `cause` the read failure, so the
 * status and headers stay with the caller.
 */
class SubmitResponseCapture extends DocumentApi {
  response: GeminaErrorResponse | undefined;

  override async createDocumentProcessingRequest(
    requestParameters: CreateDocumentProcessingRequestRequest,
    initOverrides?: RequestInit | InitOverrideFunction,
  ): Promise<DocumentProcessingResultOutDTO> {
    return this.accept(await this.createDocumentProcessingRequestRaw(requestParameters, initOverrides));
  }

  override async createWebDocumentProcessingRequest(
    requestParameters: CreateWebDocumentProcessingRequestRequest,
    initOverrides?: RequestInit | InitOverrideFunction,
  ): Promise<DocumentProcessingResultOutDTO> {
    return this.accept(await this.createWebDocumentProcessingRequestRaw(requestParameters, initOverrides));
  }

  private async accept(
    response: ApiResponse<DocumentProcessingResultOutDTO>,
  ): Promise<DocumentProcessingResultOutDTO> {
    const read = await readBodyOnce(response.raw);
    if (!read.ok) {
      // The body broke off mid-read (or was aborted, or a custom fetchApi's
      // stream failed): keep the accepted status and headers, Location among
      // them, on the generated error, with the read failure as its cause.
      throw Object.assign(
        new ResponseError(read.response, 'The accepted submit response body could not be read'),
        { cause: read.failure },
      );
    }
    const captured = { status: read.response.status, body: read.text };
    this.response = captured;
    if (parseJsonObject(captured.body) === undefined) {
      throw new GeminaError(
        'Malformed server response: the submit response body is not a JSON object',
        captured,
      );
    }
    response.raw = read.response;
    try {
      return await response.value();
    } catch (failure) {
      // The body is a JSON object, so the only failure left is the generated
      // result reader's TypeError for a field of the wrong shape.
      if (failure instanceof TypeError) {
        throw Object.assign(
          new GeminaError('Malformed server response: the result model cannot read the submit response body', captured),
          { cause: failure },
        );
      }
      throw failure;
    }
  }
}

/**
 * `submitDocument`'s rule for a submit the API accepted (2xx). With the
 * captured response, its body decides first: a failed envelope throws
 * `GeminaProcessingError`, any other `failed` body is malformed. Without one
 * (an injected `DocumentApi` returned only a result), a `failed` result throws
 * `GeminaProcessingError` with no response details. Then the submit rule: the
 * three successful terminal statuses return, and every other status needs
 * `meta.correlationId`.
 */
function acceptSubmission(
  result: DocumentProcessingResultOutDTO,
  response: GeminaErrorResponse | undefined,
): DocumentProcessingResultOutDTO {
  if (response !== undefined && parseJsonObject(response.body)?.status === ResponseStatus.Failed) {
    throw (
      failedEnvelopeError(response) ??
      new GeminaError(
        'Malformed server response: a failed submit response without an errors list of objects',
        response,
      )
    );
  }
  if (result.status === ResponseStatus.Failed) {
    throw new GeminaProcessingError(result);
  }
  if (isTerminal(result.status)) {
    return result;
  }
  const correlationId = result.meta?.correlationId;
  if (correlationId == null || correlationId === '') {
    throw new GeminaError(
      `Malformed server response: a submit response with status "${result.status}" is missing meta.correlationId`,
      response,
    );
  }
  return result;
}

/**
 * The API's failed envelope (`api_exception_handlers.py`): a JSON object with
 * `status: "failed"` and an `errors` list of JSON objects, sent with any HTTP
 * status and with `meta` null or not. Returns the `GeminaProcessingError` for
 * such a body, its result read from a copy in which a missing `data` is null
 * and a missing or null `meta` is `{}`; the malformed-response `GeminaError`,
 * its `cause` the reader's error, when the result model can't read that copy;
 * `undefined` for any other body.
 */
function failedEnvelopeError(response: GeminaErrorResponse): GeminaError | undefined {
  const json = parseJsonObject(response.body);
  if (json === undefined || json.status !== ResponseStatus.Failed || !isListOfObjects(json.errors)) {
    return undefined;
  }
  const read = readResult({ ...json, data: json.data ?? null, meta: json.meta ?? {} });
  if (!read.ok) {
    return Object.assign(
      new GeminaError('Malformed server response: a failed envelope the result model cannot read', response),
      { cause: read.failure },
    );
  }
  return new GeminaProcessingError(read.result, undefined, response);
}

/**
 * `json` read as a processing result by the generated reader, which throws a
 * `TypeError` for a field of the wrong shape (`data.extractions` that is not
 * a list, say): that gives `ok: false` with the error. A date it can't parse
 * is read as an invalid `Date`, not refused.
 */
function readResult(
  json: Record<string, unknown>,
): { ok: true; result: DocumentProcessingResultOutDTO } | { ok: false; failure: TypeError } {
  try {
    return { ok: true, result: DocumentProcessingResultOutDTOFromJSON(json) };
  } catch (failure) {
    if (failure instanceof TypeError) {
      return { ok: false, failure };
    }
    throw failure;
  }
}

/** The body as a JSON object, or `undefined` when it is not JSON or not an object. */
function parseJsonObject(body: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  return isJsonObject(value) ? value : undefined;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isListOfObjects(value: unknown): boolean {
  return Array.isArray(value) && value.every(isJsonObject);
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status <= 299;
}
