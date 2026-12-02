package co.gemina.sdk;

import java.lang.reflect.Type;
import java.net.URI;
import java.time.DateTimeException;
import java.util.List;
import java.util.Random;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionException;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;
import java.util.function.Predicate;

import com.google.gson.JsonParseException;

import co.gemina.sdk.generated.ApiClient;
import co.gemina.sdk.generated.ApiException;
import co.gemina.sdk.generated.api.BillingApi;
import co.gemina.sdk.generated.api.ChatApi;
import co.gemina.sdk.generated.api.DocumentApi;
import co.gemina.sdk.generated.api.FilesApi;
import co.gemina.sdk.generated.api.RetrievalApi;
import co.gemina.sdk.generated.api.SessionsApi;
import co.gemina.sdk.generated.api.SubscriptionsApi;
import co.gemina.sdk.generated.api.TemplatesApi;
import co.gemina.sdk.generated.api.WebhooksApi;
import co.gemina.sdk.generated.model.ChatQueryInDTO;
import co.gemina.sdk.generated.model.ChatQueryOutDTO;
import co.gemina.sdk.generated.model.AddExtractionsInDTO;
import co.gemina.sdk.generated.model.DocumentAddExtractionsOutDTO;
import co.gemina.sdk.generated.model.DocumentProcessingResultOutDTO;
import co.gemina.sdk.generated.model.QueryMetaDTO;
import co.gemina.sdk.generated.model.QueryMetaDTO.IndexingStateEnum;
import co.gemina.sdk.generated.model.RetrievalFiltersDTO;
import co.gemina.sdk.generated.model.RetrievalQueryInDTO;
import co.gemina.sdk.generated.model.RetrievalQueryOutDTO;
import co.gemina.sdk.generated.model.UploadExtractionTypeEnum;
import co.gemina.sdk.generated.model.ResponseStatus;
import co.gemina.sdk.generated.model.WebDocumentUploadInDTO;

/**
 * The Gemina API client facade.
 *
 * <p>Construct with your API key (sent as the {@code X-API-Key} header), then
 * either call the one-shot {@link #processDocument} helper or reach the full
 * generated API surface through the group accessors ({@link #documents()},
 * {@link #retrieval()}, {@link #chat()}, ...).</p>
 *
 * <pre>{@code
 * GeminaClient client = new GeminaClient(System.getenv("GEMINA_API_KEY"));
 * DocumentProcessingResultOutDTO result = client.processDocument(
 *         GeminaDocumentSource.fromFile(new File("invoice.pdf")),
 *         Arrays.asList(UploadExtractionTypeEnum.INVOICE_HEADERS),
 *         null);
 * }</pre>
 */
public class GeminaClient {

    /** Production API base URL. */
    public static final String DEFAULT_BASE_URL = "https://api.gemina.co";

    private static final double BACKOFF_MULTIPLIER = 1.5;
    private static final double JITTER_MIN = 0.8;
    private static final double JITTER_SPAN = 0.4; // [0.8, 1.2]

    /** Transient poll failures tolerated in a row before the last error is rethrown. */
    private static final int MAX_CONSECUTIVE_POLL_FAILURES = 3;

    static {
        // JSON's adapters are static/global, so installing once at class load
        // covers every construction path — including the
        // GeminaClient(ApiClient) constructor with a caller-supplied client,
        // which previously kept the generated default (strict
        // ISO_OFFSET_DATE_TIME) and failed on the API's offset-less
        // timestamps. Raw generated-client usage that never touches this
        // facade is out of scope, same as the multipart fix in
        // GeminaApiClient.
        LenientJson.install();
    }

    private final ApiClient apiClient;

    private DocumentApi documentApi;
    private RetrievalApi retrievalApi;
    private ChatApi chatApi;
    private TemplatesApi templatesApi;
    private FilesApi filesApi;
    private GeminaFileTagApi fileTagApi;
    private SessionsApi sessionsApi;
    private SubscriptionsApi subscriptionsApi;
    private BillingApi billingApi;
    private WebhooksApi webhooksApi;

    /** API-key client against the production base URL ({@value #DEFAULT_BASE_URL}). */
    public GeminaClient(String apiKey) {
        this(apiKey, DEFAULT_BASE_URL);
    }

    /** API-key client against a custom base URL (staging / self-hosted). */
    public GeminaClient(String apiKey, String baseUrl) {
        this(buildApiClient(baseUrl));
        if (apiKey == null || apiKey.isEmpty()) {
            throw new IllegalArgumentException("apiKey must not be null or empty");
        }
        apiClient.setApiKey(apiKey); // APIKeyHeader scheme -> X-API-Key header
    }

    /**
     * Escape hatch: wrap a pre-built generated {@link ApiClient} (custom
     * OkHttpClient, proxies, interceptors, ...). Authentication must already be
     * configured on it.
     *
     * <p>{@link #processDocument} sends a correct file form through a plain
     * generated {@link ApiClient} too (with the limits below). For direct calls to the other document file routes
     * ({@code /requests/user}, {@code /uploads}, {@code /uploads/user}), pass a
     * {@link GeminaApiClient}: the plain generated one JSON-encodes their form
     * values and the API rejects them with a 422. Extend
     * {@link GeminaApiClient} too if your client overrides {@code buildCall}:
     * the file submit has to rebuild a plain client's call to correct its
     * body, so a {@code buildCall} override (a per-call timeout, say) does
     * not reach it. A client whose own {@code buildRequestBodyMultipart}
     * returns something other than a {@code MultipartBody} owns the form
     * encoding, and its file submit is sent as it built it.</p>
     */
    public GeminaClient(ApiClient apiClient) {
        if (apiClient == null) {
            throw new IllegalArgumentException("apiClient must not be null");
        }
        this.apiClient = apiClient;
    }

    /**
     * Session-token client (the {@code OAuth2PasswordBearer} bearer scheme)
     * against the production base URL. Used by browser/session contexts with
     * short-lived tokens minted via {@code POST /v1/sessions/token}.
     *
     * <p>The factory sends whatever bearer token it is given. A retrieval token
     * from {@code sessions()} does not reach the {@link #webhooks()} group, which
     * needs the account-login JWT (the token the console signs in with).</p>
     */
    public static GeminaClient withSessionToken(String token) {
        return withSessionToken(token, DEFAULT_BASE_URL);
    }

    /** Session-token client against a custom base URL. */
    public static GeminaClient withSessionToken(String token, String baseUrl) {
        if (token == null || token.isEmpty()) {
            throw new IllegalArgumentException("token must not be null or empty");
        }
        ApiClient generatedClient = buildApiClient(baseUrl);
        generatedClient.setAccessToken(token); // OAuth2PasswordBearer scheme
        return new GeminaClient(generatedClient);
    }

    private static ApiClient buildApiClient(String baseUrl) {
        if (baseUrl == null || baseUrl.isEmpty()) {
            throw new IllegalArgumentException("baseUrl must not be null or empty");
        }
        ApiClient generatedClient = new GeminaApiClient();
        generatedClient.setBasePath(trimTrailingSlash(baseUrl));
        generatedClient.setUserAgent("gemina-sdk-java/" + SdkVersion.VERSION);
        // Lenient datetime format is installed globally by this class's
        // static initializer; no per-client call needed.
        return generatedClient;
    }

    private static String trimTrailingSlash(String baseUrl) {
        return baseUrl.endsWith("/") ? baseUrl.substring(0, baseUrl.length() - 1) : baseUrl;
    }

    /** The underlying generated {@link ApiClient} (shared by all API groups). */
    public ApiClient getApiClient() {
        return apiClient;
    }

    // ------------------------------------------------------------------
    // Generated API groups — lazily constructed, full surface, zero wrapping.
    // ------------------------------------------------------------------

    public synchronized DocumentApi documents() {
        if (documentApi == null) {
            documentApi = new GeminaDocumentApi(apiClient);
        }
        return documentApi;
    }

    public synchronized RetrievalApi retrieval() {
        if (retrievalApi == null) {
            retrievalApi = new RetrievalApi(apiClient);
        }
        return retrievalApi;
    }

    public synchronized ChatApi chat() {
        if (chatApi == null) {
            chatApi = new ChatApi(apiClient);
        }
        return chatApi;
    }

    public synchronized TemplatesApi templates() {
        if (templatesApi == null) {
            templatesApi = new TemplatesApi(apiClient);
        }
        return templatesApi;
    }

    public synchronized FilesApi files() {
        if (filesApi == null) {
            filesApi = new FilesApi(apiClient);
        }
        return filesApi;
    }

    public synchronized GeminaFileTagApi fileTag() {
        if (fileTagApi == null) {
            fileTagApi = new GeminaFileTagApi(apiClient);
        }
        return fileTagApi;
    }

    public synchronized SessionsApi sessions() {
        if (sessionsApi == null) {
            sessionsApi = new SessionsApi(apiClient);
        }
        return sessionsApi;
    }

    public synchronized SubscriptionsApi subscriptions() {
        if (subscriptionsApi == null) {
            subscriptionsApi = new SubscriptionsApi(apiClient);
        }
        return subscriptionsApi;
    }

    public synchronized BillingApi billing() {
        if (billingApi == null) {
            billingApi = new BillingApi(apiClient);
        }
        return billingApi;
    }

    /**
     * Webhook endpoints and their delivery log. These routes need the
     * account-login token: build the client with {@link #withSessionToken(String)}.
     * An API key is refused.
     */
    public synchronized WebhooksApi webhooks() {
        if (webhooksApi == null) {
            webhooksApi = new WebhooksApi(apiClient);
        }
        return webhooksApi;
    }

    // Package-private setters so unit tests can swap in mocked API instances.

    synchronized void setDocumentsApi(DocumentApi documentApi) {
        this.documentApi = documentApi;
    }

    synchronized void setRetrievalApi(RetrievalApi retrievalApi) {
        this.retrievalApi = retrievalApi;
    }

    synchronized void setChatApi(ChatApi chatApi) {
        this.chatApi = chatApi;
    }

    synchronized void setTemplatesApi(TemplatesApi templatesApi) {
        this.templatesApi = templatesApi;
    }

    synchronized void setFilesApi(FilesApi filesApi) {
        this.filesApi = filesApi;
    }

    synchronized void setFileTagApi(GeminaFileTagApi fileTagApi) {
        this.fileTagApi = fileTagApi;
    }

    synchronized void setSessionsApi(SessionsApi sessionsApi) {
        this.sessionsApi = sessionsApi;
    }

    synchronized void setSubscriptionsApi(SubscriptionsApi subscriptionsApi) {
        this.subscriptionsApi = subscriptionsApi;
    }

    synchronized void setBillingApi(BillingApi billingApi) {
        this.billingApi = billingApi;
    }

    synchronized void setWebhooksApi(WebhooksApi webhooksApi) {
        this.webhooksApi = webhooksApi;
    }

    // ------------------------------------------------------------------
    // Stateful chat convenience
    // ------------------------------------------------------------------

    /**
     * Start a stateful {@link GeminaChatConversation} that threads the
     * server-issued {@code sessionId} across turns for you, so follow-up
     * questions keep context — you never touch the id. The full one-shot
     * surface stays available on {@link #chat()}.
     *
     * <pre>{@code
     * GeminaClient.GeminaChatConversation chat = client.conversation();
     * chat.send("How much did I spend at Acme in Q1?");
     * chat.send("And the biggest invoice?"); // remembers Acme / Q1
     * chat.delete();                          // end it server-side
     * }</pre>
     */
    public GeminaChatConversation conversation() {
        return new GeminaChatConversation(chat(), null);
    }

    /**
     * {@link #conversation()} that also forwards an {@code endUserId} with each
     * turn (API-key path only; on the session-token path the token's signed
     * scope wins server-side).
     */
    public GeminaChatConversation conversation(String endUserId) {
        return new GeminaChatConversation(chat(), endUserId);
    }

    /**
     * A stateful chat conversation that threads the server-issued
     * {@code sessionId} across turns, so follow-up questions keep context —
     * you never touch the id. Create one with {@link GeminaClient#conversation()}.
     *
     * <p>A turn that carries a stale session (24h idle TTL, or after
     * {@link #reset()}) fails with the API's {@code 404
     * CHAT_SESSION_NOT_FOUND}; catch the {@link ApiException}, call
     * {@link #reset()}, and resend to continue in a fresh conversation. This
     * helper does not auto-retry.</p>
     *
     * <p>Not thread-safe: a single conversation is a linear back-and-forth and
     * is expected to be driven from one thread at a time.</p>
     */
    public static final class GeminaChatConversation {

        private final ChatApi chat;
        private final String endUserId;
        private UUID currentSessionId;

        private GeminaChatConversation(ChatApi chat, String endUserId) {
            this.chat = chat;
            this.endUserId = endUserId;
        }

        /**
         * The current conversation id — {@code null} before the first turn or
         * after a {@link #reset()}.
         */
        public UUID getSessionId() {
            return currentSessionId;
        }

        /**
         * Send one turn; its answer continues this conversation. The first turn
         * omits the session id; every following turn threads the id the server
         * issued.
         *
         * @param message the user message for this turn
         * @return the full chat reply (answer, confidence, citations, sessionId)
         * @throws ApiException transport/HTTP errors from the generated client,
         *     unwrapped — including {@code 404 CHAT_SESSION_NOT_FOUND} when the
         *     threaded session has expired ({@link #reset()} and resend)
         */
        public ChatQueryOutDTO send(String message) throws ApiException {
            ChatQueryInDTO body = new ChatQueryInDTO()
                    .message(message)
                    .endUserId(endUserId)
                    .sessionId(currentSessionId); // null on the first turn
            ChatQueryOutDTO result = chat.chatQuery(body);
            if (result.getSessionId() != null) {
                currentSessionId = result.getSessionId();
            }
            return result;
        }

        /** Forget the conversation locally; the next {@link #send} starts a new one. */
        public void reset() {
            currentSessionId = null;
        }

        /**
         * End the conversation: delete it server-side (mirrors a "New chat"
         * action) and forget it locally. No-op if no turn has been sent yet.
         *
         * @throws ApiException transport/HTTP errors from the generated client, unwrapped
         */
        public void delete() throws ApiException {
            UUID sessionId = currentSessionId;
            currentSessionId = null;
            if (sessionId != null) {
                chat.deleteChatSession(sessionId);
            }
        }
    }

    // ------------------------------------------------------------------
    // processDocument — the headline one-call flow
    // ------------------------------------------------------------------

    /** {@link #processDocument(GeminaDocumentSource, List, ProcessDocumentOptions)} with default options. */
    public DocumentProcessingResultOutDTO processDocument(
            GeminaDocumentSource source, List<UploadExtractionTypeEnum> extractionTypes) throws ApiException {
        return processDocument(source, extractionTypes, null);
    }

    /**
     * Submit a document via the async endpoints, poll until terminal, and
     * return the typed result. Blocks the calling thread (see
     * {@link #processDocumentAsync} for a {@link CompletableFuture} variant).
     *
     * <p>Files submit via {@code POST /v1/documents/requests} (multipart); URLs
     * via {@code POST /v1/documents/requests/web}. The helper then polls
     * {@code GET /v1/documents/results/{correlationId}} with exponential
     * backoff (starting at {@code initialIntervalSeconds}, growing x1.5 per
     * attempt, capped at {@code maxIntervalSeconds}, each wait jittered by a
     * random factor in [0.8, 1.2]) until the result is terminal or the overall
     * {@code timeoutSeconds} deadline passes.</p>
     *
     * <p>Transient poll failures are retried — the document is already
     * submitted, so a load-balancer blip must not orphan it: a poll error
     * whose body is not a terminal {@code failed} result counts as a failed
     * attempt but polling continues on the same backoff schedule and overall
     * deadline. After 3 consecutive such failures the last error is rethrown
     * unchanged; any successful poll resets the counter. Two answers are not
     * transient, and the first one is rethrown unchanged: the API's lookup
     * failure (HTTP 404 with {@code CORRELATION_NOT_FOUND_ERROR}: a
     * correlation that is missing or not this API key's) and its rejection
     * of the API key (HTTP 403 with {@code ACCESS_DENIED_ERROR}: revoked,
     * unknown or not allowed to call; or {@code IP_NOT_ALLOWED}: the IP is
     * outside the key's allowlist). Submit errors are never retried
     * (nothing was accepted yet) — they pass through unwrapped.</p>
     *
     * <ul>
     *   <li>{@code success} / {@code partial} / {@code empty} — the result is
     *       returned (check {@code getStatus()}; {@code partial}/{@code empty}
     *       still carry usable data/meta).</li>
     *   <li>{@code failed} — throws {@link GeminaProcessingException} carrying
     *       the full result.</li>
     *   <li>Deadline exceeded — throws {@link GeminaTimeoutException} carrying
     *       the {@code correlationId} and the last seen result.</li>
     *   <li>The submit is {@link #submitDocument}'s, read by the same rule:
     *       the API's failed envelope ({@code status: "failed"} with an
     *       {@code errors} list of objects), whatever the HTTP status (a 409
     *       conflict, a 401, a 429), throws {@link GeminaProcessingException}
     *       with the response's {@link GeminaException#getHttpStatus()} and
     *       {@link GeminaException#getResponseBody()} (and, outside 200–299,
     *       the generated client's {@link ApiException} for it as its cause);
     *       a 2xx body that is not a result throws the malformed-response
     *       {@link GeminaException} with the status and body; any other
     *       status outside 200–299 throws that {@link ApiException}.</li>
     * </ul>
     *
     * @param source          the document (file or URL)
     * @param extractionTypes required, non-empty list of extraction types
     * @param options         optional submission fields + polling knobs, or {@code null} for defaults
     * @throws ApiException transport/HTTP errors from the generated client, unwrapped
     */
    public DocumentProcessingResultOutDTO processDocument(
            GeminaDocumentSource source,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options) throws ApiException {
        checkSubmitArguments(source, extractionTypes);
        ProcessDocumentOptions opts = options != null ? options : ProcessDocumentOptions.defaults();

        long startNanos = System.nanoTime(); // the timeout covers the submit and the poll
        // submitDocument raises a failed submit and returns either a successful
        // terminal result or one that carries meta.correlationId.
        DocumentProcessingResultOutDTO accepted = submitDocument(source, extractionTypes, opts);
        if (isTerminal(accepted)) {
            return accepted;
        }
        return pollUntilTerminal(accepted.getMeta().getCorrelationId(), accepted, opts, startNanos);
    }

    /** {@link #submitDocument(GeminaDocumentSource, List, ProcessDocumentOptions)} with default options. */
    public DocumentProcessingResultOutDTO submitDocument(
            GeminaDocumentSource source, List<UploadExtractionTypeEnum> extractionTypes) throws ApiException {
        return submitDocument(source, extractionTypes, null);
    }

    /**
     * Submit a document once and return the accepted result without waiting,
     * so you can save {@code getMeta().getCorrelationId()} before you read the
     * result yourself
     * ({@code documents().getDocumentProcessingResultByCorrelationId}). The
     * request is exactly {@link #processDocument}'s: the same endpoints,
     * encoding and submission options. It makes one submission, subject to
     * OkHttp's own retry behaviour, and never polls.
     *
     * <p>Reuses {@link ProcessDocumentOptions}; its polling knobs (timeout,
     * intervals, sleeper, random) do not apply and are ignored.</p>
     *
     * <ul>
     *   <li>{@code success} / {@code partial} / {@code empty} — returned as
     *       they are.</li>
     *   <li>Any other status ({@code pending}, {@code in_process}, or one this
     *       SDK doesn't know) — returned when it carries
     *       {@code meta.correlationId}; without one it throws
     *       {@link GeminaException} (malformed server response).</li>
     *   <li>The API's failed envelope ({@code status: "failed"} with an
     *       {@code errors} list of objects), whatever the HTTP status — throws
     *       {@link GeminaProcessingException} carrying the result.</li>
     *   <li>Any other status outside 200–299 — throws {@link ApiException},
     *       as the generated client builds it.</li>
     *   <li>A 2xx body that is not a JSON object, says {@code failed} without
     *       an {@code errors} list of objects, or can't be read as a result —
     *       throws {@link GeminaException} (malformed).</li>
     * </ul>
     *
     * <p>The helper's errors carry the response's
     * {@link GeminaException#getHttpStatus()} and exact
     * {@link GeminaException#getResponseBody()}. The submit is the call the
     * document group builds ({@code create...Call}), read by this method
     * itself, so the body is classified before the result model reads it; an
     * override of the call builder applies.</p>
     *
     * @param source          the document (file or URL)
     * @param extractionTypes required, non-empty list of extraction types
     * @param options         optional submission fields, or {@code null} for none
     * @throws ApiException a non-2xx response that is not the failed envelope, or an I/O failure
     */
    public DocumentProcessingResultOutDTO submitDocument(
            GeminaDocumentSource source,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options) throws ApiException {
        checkSubmitArguments(source, extractionTypes);
        ProcessDocumentOptions opts = options != null ? options : ProcessDocumentOptions.defaults();

        String externalId = externalIdOf(opts);
        okhttp3.Call call = source.isUrl()
                ? documents().createWebDocumentProcessingRequestCall(webUpload(source, extractionTypes, opts, externalId),
                        null)
                : documents().createDocumentProcessingRequestCall(externalId, extractionTypes, source.getFile(),
                        opts.getCorrection(), opts.getEndUserId(), opts.getEvaluation(),
                        opts.getIncludeCoordinates(), opts.getModelType(), opts.getTemplateId(), opts.getThinking(),
                        null);
        return SubmitResponses.accept(SubmitResponses.execute(call));
    }

    /**
     * Adds extraction types to a document Gemina already stores, then polls
     * until terminal and returns the typed result — the add-on twin of
     * {@link #processDocument} for a document you uploaded earlier (via
     * {@code processDocument}, FileTag or an MCP tool), addressed by its id. No
     * file is re-uploaded: the stored document is re-extracted with the new
     * {@code extractionTypes}. Billing and page limits apply per added type
     * exactly as on an upload.
     *
     * <p>Reuses {@link ProcessDocumentOptions}; the upload-only external-id and
     * end-user-id options do not apply and are ignored. Terminal semantics
     * match {@code processDocument}: {@code failed} throws
     * {@link GeminaProcessingException} and the deadline throws
     * {@link GeminaTimeoutException}. The add-on request itself is never retried
     * — a rejected request (404 unknown document, 409 type already present, 410
     * content purged, 422 {@code custom_template} without a template, 429 out of
     * credits / over quota) surfaces as {@link ApiException}, and a 2xx response
     * without a readable {@code pollCorrelationId} as the malformed-response
     * {@link GeminaException} with its status and body. The add-on request is
     * the document group's {@code addDocumentExtractionsCall}, read by this
     * method itself.
     *
     * @param documentId      the stored document's id
     * @param extractionTypes non-empty list of types to add
     * @param options         per-extraction and polling options, or {@code null} for defaults
     * @return the terminal processing result (both old and new extractions)
     * @throws ApiException if the add-on request is rejected, or polling fails transiently past the retry budget
     */
    public DocumentProcessingResultOutDTO addExtractionsAndWait(
            UUID documentId,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options) throws ApiException {
        if (documentId == null) {
            throw new IllegalArgumentException("documentId must not be null");
        }
        if (extractionTypes == null || extractionTypes.isEmpty()) {
            throw new IllegalArgumentException("extractionTypes must be a non-empty list");
        }
        ProcessDocumentOptions opts = options != null ? options : ProcessDocumentOptions.defaults();

        long startNanos = System.nanoTime();
        AddExtractionsInDTO body = new AddExtractionsInDTO()
                .extractionTypes(extractionTypes)
                .templateId(opts.getTemplateId())
                .modelType(opts.getModelType())
                .thinking(opts.getThinking())
                .evaluation(opts.getEvaluation())
                .correction(opts.getCorrection())
                .includeCoordinates(opts.getIncludeCoordinates());

        // A rejection is the ApiException as the generated client builds it,
        // never a processing failure; a 2xx body that is not a result is malformed.
        DocumentAddExtractionsOutDTO submitted = SubmitResponses.acceptAddExtractions(
                SubmitResponses.execute(documents().addDocumentExtractionsCall(documentId, body, null)));
        // The add-on's pollCorrelationId is the document's owning correlation,
        // so the existing results endpoint and poll loop apply unchanged.
        return pollUntilTerminal(submitted.getPollCorrelationId(), null, opts, startNanos);
    }

    /** {@link #waitForProcessingResult(UUID, ProcessDocumentOptions)} with default options. */
    public DocumentProcessingResultOutDTO waitForProcessingResult(UUID correlationId) throws ApiException {
        return waitForProcessingResult(correlationId, null);
    }

    /**
     * Wait on a request submitted earlier, by its saved correlation id (from
     * {@link #submitDocument}, or a {@link GeminaTimeoutException}), and return
     * its terminal result. Nothing is submitted: this is
     * {@link #processDocument}'s poll alone, with a deadline that starts now.
     *
     * <p>The first {@code GET /v1/documents/results/{correlationId}} comes
     * after the first wait; the waits, the terminal statuses, the retried
     * transient failures and the timeout are exactly {@link #processDocument}'s.
     * Reuses {@link ProcessDocumentOptions} for its polling knobs (timeout,
     * intervals, sleeper, random); its submission fields are ignored.</p>
     *
     * @param correlationId the request's {@code meta.correlationId}
     * @param options       polling knobs, or {@code null} for defaults
     * @return the terminal result ({@code success}, {@code partial} or {@code empty})
     * @throws GeminaProcessingException the request ended {@code failed}
     * @throws GeminaTimeoutException    the deadline passed; carries the id and
     *                                   the last polled result ({@code null} if no poll succeeded)
     * @throws ApiException              3 consecutive poll failures: the last one, unchanged;
     *                                   or, at once, the API's lookup failure (HTTP 404
     *                                   {@code CORRELATION_NOT_FOUND_ERROR}: an id that is
     *                                   missing or not this API key's) or its rejection of
     *                                   the API key (HTTP 403 {@code ACCESS_DENIED_ERROR} or
     *                                   {@code IP_NOT_ALLOWED})
     */
    public DocumentProcessingResultOutDTO waitForProcessingResult(
            UUID correlationId, ProcessDocumentOptions options) throws ApiException {
        if (correlationId == null) {
            throw new IllegalArgumentException("correlationId must not be null");
        }
        ProcessDocumentOptions opts = options != null ? options : ProcessDocumentOptions.defaults();
        return pollUntilTerminal(correlationId, null, opts, System.nanoTime());
    }

    /**
     * {@link #waitForIndexingReady(String, String, ProcessDocumentOptions)}
     * from a client whose session token is pinned to the end user the
     * document was uploaded with: the token supplies that end user, so no
     * {@code endUserId} is sent. Default options.
     *
     * @param externalId the document's {@code externalId}, non-empty
     */
    public QueryMetaDTO waitForIndexingReady(String externalId) throws ApiException {
        return waitForIndexingReady(externalId, null, null);
    }

    /** {@link #waitForIndexingReady(String, String, ProcessDocumentOptions)} with default options. */
    public QueryMetaDTO waitForIndexingReady(String externalId, String endUserId) throws ApiException {
        return waitForIndexingReady(externalId, endUserId, null);
    }

    /**
     * Wait until a document can be searched and asked about: until the
     * retrieval scope of one exact {@code externalId} and {@code endUserId}
     * reads {@code ready}, and return that query's meta.
     *
     * <p>Each attempt is one structured {@code retrieval().retrievalQuery}
     * with {@code limit: 1} and exactly those two filters, and counts against
     * the retrieval rate limit. Readiness covers that scope only: every
     * document with that {@code externalId} and {@code endUserId} has finished
     * processing and has its search vectors. The document's end user is the
     * one its upload stored, so upload it with {@code endUserId} (the document
     * submits take it from the request). The API reports readiness only when
     * the query has an end user: pass the same {@code endUserId} here, or
     * pass {@code null} only when this client's session token is pinned to
     * that end user, which then supplies it to the query. A document uploaded
     * without an {@code endUserId} is never in a scope, and a scope no
     * document matches reads {@code preparing} until the timeout.</p>
     *
     * <p>The waits, the deadline and the retried transient failures are
     * {@link #processDocument}'s poll's: a query that fails 3 times in a row
     * (a 429 or 403 included) rethrows the last {@link ApiException}
     * unchanged. Reuses {@link ProcessDocumentOptions} for its polling knobs;
     * its submission fields are ignored.</p>
     *
     * @param externalId the document's {@code externalId}, non-empty
     * @param endUserId  the {@code endUserId} the document was uploaded with,
     *                   or {@code null} on a client whose session token is pinned to it
     * @param options    polling knobs, or {@code null} for defaults
     * @return the meta of the query that read {@code ready}
     * @throws GeminaIndexingException {@code unavailable} (readiness failed for
     *         the scope; ordinary search over results already indexed may still
     *         work), {@code no_state} (no end user in effect),
     *         {@code unknown_state}, or {@code timeout}; see {@link GeminaIndexingReason}
     * @throws GeminaException         a query response without {@code meta}, or
     *         one the query model can't read (malformed server response)
     * @throws ApiException            3 consecutive query failures: the last one, unchanged
     */
    public QueryMetaDTO waitForIndexingReady(String externalId, String endUserId, ProcessDocumentOptions options)
            throws ApiException {
        if (externalId == null || externalId.isEmpty()) {
            throw new IllegalArgumentException("externalId must be a non-empty string");
        }
        ProcessDocumentOptions opts = options != null ? options : ProcessDocumentOptions.defaults();
        long startNanos = System.nanoTime();
        RetrievalQueryInDTO query = new RetrievalQueryInDTO()
                .mode(RetrievalQueryInDTO.ModeEnum.STRUCTURED)
                .limit(1)
                .filters(new RetrievalFiltersDTO().externalId(externalId).endUserId(endUserId));
        String scope = indexingScope(externalId, endUserId);
        return pollUntil(
                budgetNanos -> queryMeta(query, budgetNanos),
                failure -> false,
                meta -> isIndexingReady(meta, scope, externalId, endUserId),
                null,
                lastMeta -> new GeminaIndexingException(GeminaIndexingReason.TIMEOUT,
                        "Timed out waiting for " + scope + " to become searchable; it is still preparing",
                        externalId, endUserId, lastMeta),
                "indexing (" + scope + ")",
                opts,
                startNanos);
    }

    private static String indexingScope(String externalId, String endUserId) {
        return endUserId != null
                ? "externalId=" + externalId + ", endUserId=" + endUserId
                : "externalId=" + externalId + " (endUserId from the pinned session token)";
    }

    /**
     * One readiness query, cut off when {@code budgetNanos} runs out, and its
     * meta. A response without {@code meta}, or one the query model can't
     * read, is a malformed server response and ends the wait at once.
     */
    private QueryMetaDTO queryMeta(RetrievalQueryInDTO query, long budgetNanos) throws ApiException {
        RetrievalApi api = retrieval();
        okhttp3.Call call = api.retrievalQueryCall(query, null);
        RetrievalQueryOutDTO response;
        try {
            response = executeWithin(api.getApiClient(), call, RetrievalQueryOutDTO.class, budgetNanos);
        } catch (JsonParseException | IllegalArgumentException | ClassCastException
                | DateTimeException modelRejected) {
            throw SubmitResponses.malformed("the query model can't read the retrieval query response "
                    + "(it has no meta, or a field the model rejects)", modelRejected);
        }
        if (response == null || response.getMeta() == null) {
            throw SubmitResponses.malformed("the retrieval query response has no meta", null);
        }
        return response.getMeta();
    }

    /**
     * {@code true} for {@code ready}, {@code false} for {@code preparing};
     * every other state ends the wait with a {@link GeminaIndexingException}.
     */
    private static boolean isIndexingReady(QueryMetaDTO meta, String scope, String externalId, String endUserId) {
        IndexingStateEnum state = meta.getIndexingState();
        if (state == IndexingStateEnum.READY) {
            return true;
        }
        if (state == IndexingStateEnum.PREPARING) {
            return false;
        }
        if (state == IndexingStateEnum.UNAVAILABLE) {
            throw new GeminaIndexingException(GeminaIndexingReason.UNAVAILABLE,
                    "Readiness failed for " + scope + " (indexingState unavailable: a failed extraction, "
                            + "no indexable content, or indexing skipped); ordinary search over results "
                            + "already indexed may still work",
                    externalId, endUserId, meta);
        }
        if (state == null) {
            throw new GeminaIndexingException(GeminaIndexingReason.NO_STATE,
                    "The query for " + scope + " reported no indexingState: the API reports it only for an "
                            + "exact externalId with an endUserId. Pass endUserId, or use a session token "
                            + "pinned to an end user",
                    externalId, endUserId, meta);
        }
        throw new GeminaIndexingException(GeminaIndexingReason.UNKNOWN_STATE,
                "The query for " + scope + " reported an indexingState this SDK doesn't know ("
                        + state + "); a newer SDK may read it",
                externalId, endUserId, meta);
    }

    /**
     * Polls {@code GET /v1/documents/results/{correlationId}} until a terminal
     * status. Shared by {@link #processDocument}, {@link #addExtractionsAndWait}
     * and {@link #waitForProcessingResult}. {@code initialResult} seeds the
     * value carried by {@link GeminaTimeoutException} when the deadline passes
     * before the first successful poll — the submit result for uploads,
     * {@code null} otherwise. {@code startNanos} is when the caller's deadline
     * started (before the submit, for uploads, so the timeout covers submit +
     * poll).
     */
    private DocumentProcessingResultOutDTO pollUntilTerminal(
            UUID correlationId,
            DocumentProcessingResultOutDTO initialResult,
            ProcessDocumentOptions opts,
            long startNanos) throws ApiException {
        DocumentProcessingResultOutDTO result = pollUntil(
                budgetNanos -> {
                    DocumentApi api = documents();
                    okhttp3.Call call = api.getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
                    try {
                        return executeWithin(api.getApiClient(), call, DocumentProcessingResultOutDTO.class,
                                budgetNanos);
                    } catch (ApiException e) {
                        if (!SubmitResponses.isFinalPollFailure(e)) {
                            throwIfFailedResult(e); // terminal failed-result body -> GeminaProcessingException, never retried
                        }
                        throw e;
                    }
                },
                SubmitResponses::isFinalPollFailure,
                GeminaClient::isTerminal,
                initialResult,
                lastResult -> new GeminaTimeoutException(correlationId, lastResult),
                "document processing (correlationId=" + correlationId + ")",
                opts,
                startNanos);
        if (result.getStatus() == ResponseStatus.FAILED) {
            throw new GeminaProcessingException(result);
        }
        return result;
    }

    private static boolean isTerminal(DocumentProcessingResultOutDTO result) {
        if (result == null) {
            return false;
        }
        ResponseStatus status = result.getStatus();
        return status == ResponseStatus.FAILED
                || status == ResponseStatus.SUCCESS
                || status == ResponseStatus.PARTIAL
                || status == ResponseStatus.EMPTY;
    }

    /**
     * One attempt of a wait, given the nanoseconds left before the deadline
     * (more than 0); its {@link ApiException} counts as a transient failure.
     */
    @FunctionalInterface
    private interface PollAttempt<T> {
        T poll(long budgetNanos) throws ApiException;
    }

    /**
     * Sends one request of a wait on {@code client}, as the generated typed
     * method sends it, with OkHttp's whole-call timeout cut to
     * {@code budgetNanos}: a request still running at the deadline is cut
     * off and fails with an {@link ApiException}, like any failed attempt.
     * A shorter call timeout the client already set is kept; {@code 0} (none)
     * takes the budget.
     */
    private static <T> T executeWithin(ApiClient client, okhttp3.Call call, Type returnType, long budgetNanos)
            throws ApiException {
        long configuredNanos = call.timeout().timeoutNanos(); // the OkHttp client's callTimeout
        call.timeout().timeout(configuredNanos > 0 ? Math.min(configuredNanos, budgetNanos) : budgetNanos,
                TimeUnit.NANOSECONDS);
        return client.<T>execute(call, returnType).getData();
    }

    /**
     * The waits' one schedule. Elapsed time is the real (monotonic) time since
     * {@code startNanos} plus, for each wait, the part of it the
     * {@link Sleeper} did not really spend (none in production; a fake
     * Sleeper's whole wait, so tests stay deterministic). Each round: if the
     * deadline has passed, the timeout error; else wait the nominal interval
     * (starting at {@code initialIntervalSeconds}, growing x1.5 per attempt,
     * capped at {@code maxIntervalSeconds}) times a random jitter factor in
     * [0.8, 1.2], cut to the time left; then, if the deadline has passed, the
     * timeout error, so nothing is sent after it; else one attempt, cut off by
     * OkHttp when the time left runs out. An {@link ApiException} from the
     * attempt that {@code isFinalFailure} accepts is rethrown unchanged at
     * once. Any other one ends the wait as the timeout error (with the failure as its
     * cause) when the deadline has passed by then; otherwise it is a
     * transient failure: the wait goes on with the same schedule and
     * deadline, and the 3rd in a row is rethrown unchanged; any other
     * exception propagates at once. A successful attempt resets the count and
     * is returned when {@code isFinal} accepts it ({@code isFinal} may throw
     * to end the wait with an error).
     *
     * @param isFinalFailure which attempt failures end the wait at once, unchanged
     * @param initial    the value the timeout carries if no attempt succeeds
     * @param timeout    builds the error for the deadline, from the last value
     * @param waitingFor what is awaited, for the interruption message
     * @param startNanos when the deadline started
     */
    private <T> T pollUntil(
            PollAttempt<T> attempt,
            Predicate<ApiException> isFinalFailure,
            Predicate<T> isFinal,
            T initial,
            Function<T, GeminaException> timeout,
            String waitingFor,
            ProcessDocumentOptions opts,
            long startNanos) throws ApiException {
        long timeoutNanos = (long) (opts.getTimeoutSeconds() * 1e9);
        // ProcessDocumentOptions refuses an initial interval above the cap, so
        // the first wait honours maxIntervalSeconds too.
        double intervalSeconds = opts.getInitialIntervalSeconds();
        long unsleptNanos = 0; // requested wait a fake Sleeper did not really spend
        Random random = opts.getRandom();
        int consecutiveFailures = 0;
        T last = initial;

        while (true) {
            long remainingNanos = timeoutNanos - elapsedNanos(startNanos, unsleptNanos);
            if (remainingNanos <= 0) {
                throw timeout.apply(last);
            }

            double jitter = JITTER_MIN + random.nextDouble() * JITTER_SPAN;
            // Rounded up, so a wait cut to the time left reaches the deadline.
            long waitMillis = Math.min(Math.round(intervalSeconds * jitter * 1000.0), ceilMillis(remainingNanos));
            long sleepStarted = System.nanoTime();
            try {
                opts.getSleeper().sleep(waitMillis);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new GeminaException("Interrupted while waiting for " + waitingFor, e);
            }
            unsleptNanos += Math.max(0, TimeUnit.MILLISECONDS.toNanos(waitMillis) - (System.nanoTime() - sleepStarted));
            intervalSeconds = Math.min(intervalSeconds * BACKOFF_MULTIPLIER, opts.getMaxIntervalSeconds());

            remainingNanos = timeoutNanos - elapsedNanos(startNanos, unsleptNanos);
            if (remainingNanos <= 0) {
                throw timeout.apply(last); // never a request after the deadline
            }

            T polled;
            try {
                polled = attempt.poll(remainingNanos);
            } catch (ApiException e) {
                if (isFinalFailure.test(e)) {
                    throw e; // not a transient failure, whenever it comes
                }
                // A failure at the deadline (the attempt cut off by its
                // budget, say) ends the wait as the timeout, the failure its cause.
                if (elapsedNanos(startNanos, unsleptNanos) >= timeoutNanos) {
                    GeminaException expired = timeout.apply(last);
                    expired.initCause(e);
                    throw expired;
                }
                // Transient failure (connection error / 5xx with a non-result
                // body): keep going on the same backoff schedule and overall
                // deadline; the 3rd in a row is rethrown unchanged.
                consecutiveFailures++;
                if (consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
                    throw e;
                }
                continue;
            }
            consecutiveFailures = 0; // a successful attempt resets the counter
            last = polled;
            if (isFinal.test(polled)) {
                return polled;
            }
        }
    }

    /** The wait's elapsed time: real time since {@code startNanos} plus the waits not really spent. */
    private static long elapsedNanos(long startNanos, long unsleptNanos) {
        return System.nanoTime() - startNanos + unsleptNanos;
    }

    private static long ceilMillis(long nanos) {
        return (nanos + 999_999L) / 1_000_000L;
    }

    /**
     * The poll's mapping. The API serves a terminally-failed processing
     * result as an HTTP 500 whose body IS a {@code DocumentProcessingResultOutDTO}
     * with {@code status=failed} — the generated client surfaces that as an
     * {@link ApiException} before our terminal handling. Such a body becomes
     * {@link GeminaProcessingException}; any other body, the API's generic
     * error envelope with {@code meta: null} (a 401 or 429) included, simply
     * returns so the caller can rethrow the original {@link ApiException}
     * unchanged (see {@link SubmitResponses#failedPollResult}).
     */
    private static void throwIfFailedResult(ApiException e) {
        DocumentProcessingResultOutDTO failed = SubmitResponses.failedPollResult(e.getResponseBody());
        if (failed != null) {
            throw new GeminaProcessingException(failed);
        }
    }

    /**
     * {@link CompletableFuture} variant of {@link #processDocument}. Wraps the
     * blocking submit-and-poll flow in
     * {@link CompletableFuture#supplyAsync(java.util.function.Supplier)}, so it
     * runs on {@link java.util.concurrent.ForkJoinPool#commonPool()} and
     * occupies one of its threads for the duration of the flow. Checked
     * {@link ApiException}s surface as the future's failure cause (wrapped in a
     * {@link CompletionException}).
     */
    public CompletableFuture<DocumentProcessingResultOutDTO> processDocumentAsync(
            GeminaDocumentSource source,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options) {
        return CompletableFuture.supplyAsync(() -> {
            try {
                return processDocument(source, extractionTypes, options);
            } catch (ApiException e) {
                throw new CompletionException(e);
            }
        });
    }

    private static void checkSubmitArguments(
            GeminaDocumentSource source, List<UploadExtractionTypeEnum> extractionTypes) {
        if (source == null) {
            throw new IllegalArgumentException("source must not be null");
        }
        if (extractionTypes == null || extractionTypes.isEmpty()) {
            throw new IllegalArgumentException("extractionTypes must be a non-empty list");
        }
    }

    /** external_id is a required form field (1-100 chars); generate one when unset. */
    private static String externalIdOf(ProcessDocumentOptions opts) {
        return opts.getExternalId() != null ? opts.getExternalId() : UUID.randomUUID().toString();
    }

    /** The URL submit's body, for {@link #submitDocument}. */
    private static WebDocumentUploadInDTO webUpload(
            GeminaDocumentSource source,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions opts,
            String externalId) {
        return new WebDocumentUploadInDTO()
                .url(URI.create(source.getUrl()))
                .externalId(externalId)
                .extractionTypes(extractionTypes)
                .correction(opts.getCorrection())
                .endUserId(opts.getEndUserId())
                .evaluation(opts.getEvaluation())
                .includeCoordinates(opts.getIncludeCoordinates())
                .modelType(opts.getModelType())
                .templateId(opts.getTemplateId())
                .thinking(opts.getThinking());
    }
}
