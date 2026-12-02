using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Gemina.Sdk.Api;
using Gemina.Sdk.Client;
using Gemina.Sdk.Model;
using Newtonsoft.Json.Linq;

namespace Gemina.Sdk
{
    /// <summary>
    /// A stateful chat conversation that threads the server-issued
    /// <c>sessionId</c> across turns, so follow-up questions keep context — you
    /// never touch the id. Create one with
    /// <see cref="GeminaClient.Conversation(string)"/>.
    /// </summary>
    /// <remarks>
    /// <code>
    /// var chat = client.Conversation();
    /// await chat.SendAsync("How much did I spend at Acme in Q1?");
    /// await chat.SendAsync("And the biggest invoice?"); // remembers Acme / Q1
    /// await chat.DeleteAsync();                          // end it server-side
    /// </code>
    /// A turn that carries a stale session (24h idle TTL, or after
    /// <see cref="Reset"/>) fails with the API's 404
    /// <c>CHAT_SESSION_NOT_FOUND</c>; catch it, call <see cref="Reset"/>, and
    /// resend to continue in a fresh conversation.
    /// </remarks>
    public class GeminaChatConversation
    {
        private readonly IChatApi _chat;
        private readonly string _endUserId;
        private Guid? _currentSessionId;

        internal GeminaChatConversation(IChatApi chat, string endUserId = null)
        {
            _chat = chat;
            _endUserId = endUserId;
        }

        /// <summary>
        /// The current conversation id — <c>null</c> before the first turn or
        /// after a <see cref="Reset"/>.
        /// </summary>
        public Guid? SessionId => _currentSessionId;

        /// <summary>Sends one turn; its answer continues this conversation.</summary>
        /// <param name="message">The natural-language question to ask.</param>
        /// <param name="cancellationToken">Cancels the request.</param>
        public async Task<ChatQueryOutDTO> SendAsync(
            string message,
            CancellationToken cancellationToken = default)
        {
            // sessionId is null on the first turn (a new conversation) and the
            // threaded id thereafter; a null value is omitted from the request.
            var request = new ChatQueryInDTO(
                endUserId: _endUserId,
                message: message,
                sessionId: _currentSessionId);

            var result = await _chat
                .ChatQueryAsync(request, cancellationToken: cancellationToken)
                .ConfigureAwait(false);

            _currentSessionId = result.SessionId;
            return result;
        }

        /// <summary>
        /// Forgets the conversation locally; the next <see cref="SendAsync"/>
        /// starts a new one.
        /// </summary>
        public void Reset()
        {
            _currentSessionId = null;
        }

        /// <summary>
        /// Ends the conversation: deletes it server-side (mirrors a "New chat"
        /// action) and forgets it locally. No-op if no turn has been sent yet.
        /// </summary>
        /// <param name="cancellationToken">Cancels the request.</param>
        public async Task DeleteAsync(CancellationToken cancellationToken = default)
        {
            var sessionId = _currentSessionId;
            _currentSessionId = null;
            if (sessionId.HasValue)
            {
                await _chat
                    .DeleteChatSessionAsync(sessionId.Value, cancellationToken: cancellationToken)
                    .ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// Facade over the generated Gemina API client: one-line construction
    /// with an API key, lazily-built accessors for every API group, and the
    /// <see cref="ProcessDocumentAsync(GeminaDocumentSource, List{UploadExtractionTypeEnum}, ProcessDocumentOptions, CancellationToken)"/>
    /// submit-and-poll convenience flow.
    /// </summary>
    public class GeminaClient
    {
        /// <summary>The production Gemina API base URL.</summary>
        public const string DefaultBaseUrl = "https://api.gemina.co";

        private IDocumentApi _documents;
        private IRetrievalApi _retrieval;
        private IChatApi _chat;
        private ITemplatesApi _templates;
        private IFilesApi _files;
        private IFileTagApi _fileTag;
        private ISessionsApi _sessions;
        private ISubscriptionsApi _subscriptions;
        private IBillingApi _billing;
        private IWebhooksApi _webhooks;
        private IDocumentTransport _documentTransport;

        /// <summary>The generated operation the URL submit calls, named in its errors.</summary>
        private const string SubmitWebOperation = "CreateWebDocumentProcessingRequest";

        private static readonly Random SharedRandom = new Random();

        /// <summary>
        /// The configuration handed to every generated API group. Tweak it
        /// (timeouts, proxy, default headers, …) before first use of a group
        /// accessor.
        /// </summary>
        public Configuration Configuration { get; }

        /// <summary>
        /// Creates a client authenticating with an API key (sent as the
        /// <c>X-API-Key</c> header).
        /// </summary>
        /// <param name="apiKey">Your Gemina API key (console.gemina.co).</param>
        /// <param name="baseUrl">API base URL; override for staging or self-hosted deployments.</param>
        public GeminaClient(string apiKey, string baseUrl = DefaultBaseUrl)
        {
            if (string.IsNullOrWhiteSpace(apiKey))
            {
                throw new ArgumentException("apiKey must be a non-empty string.", nameof(apiKey));
            }

            Configuration = BuildConfiguration(baseUrl);
            Configuration.ApiKey["X-API-Key"] = apiKey;
        }

        private GeminaClient(Configuration configuration)
        {
            Configuration = configuration;
        }

        /// <summary>
        /// Creates a client authenticating with a short-lived session token
        /// (sent as a bearer <c>Authorization</c> header) instead of an API
        /// key — used by browser/session contexts.
        /// The factory sends whatever bearer token it is given. A retrieval token
        /// from <c>Sessions</c> does not reach the <see cref="Webhooks"/> group,
        /// which needs the account-login JWT (the token the console signs in with).
        /// </summary>
        /// <param name="token">Session token minted via <c>POST /v1/sessions/token</c>, or the account-login JWT for <see cref="Webhooks"/>.</param>
        /// <param name="baseUrl">API base URL; override for staging or self-hosted deployments.</param>
        public static GeminaClient WithSessionToken(string token, string baseUrl = DefaultBaseUrl)
        {
            if (string.IsNullOrWhiteSpace(token))
            {
                throw new ArgumentException("token must be a non-empty string.", nameof(token));
            }

            var configuration = BuildConfiguration(baseUrl);
            configuration.AccessToken = token;
            return new GeminaClient(configuration);
        }

        private static Configuration BuildConfiguration(string baseUrl)
        {
            if (string.IsNullOrWhiteSpace(baseUrl))
            {
                throw new ArgumentException("baseUrl must be a non-empty string.", nameof(baseUrl));
            }

            return new Configuration
            {
                BasePath = baseUrl.TrimEnd('/'),
                UserAgent = "gemina-sdk-csharp/" + SdkVersion.Version,
            };
        }

        /// <summary>Document upload, processing results, views and purging.</summary>
        public IDocumentApi Documents
        {
            get => _documents ?? (_documents = UnknownEnumValues.Tolerate(new DocumentApi(Configuration)));
            internal set => _documents = value;
        }

        /// <summary>Search and aggregate over your processed documents.</summary>
        public IRetrievalApi Retrieval
        {
            get => _retrieval ?? (_retrieval = UnknownEnumValues.Tolerate(new RetrievalApi(Configuration)));
            internal set => _retrieval = value;
        }

        /// <summary>Chat over your processed documents.</summary>
        public IChatApi Chat
        {
            get => _chat ?? (_chat = UnknownEnumValues.Tolerate(new ChatApi(Configuration)));
            internal set => _chat = value;
        }

        /// <summary>Custom extraction template management.</summary>
        public ITemplatesApi Templates
        {
            get => _templates ?? (_templates = UnknownEnumValues.Tolerate(new TemplatesApi(Configuration)));
            internal set => _templates = value;
        }

        /// <summary>File upload slots for the Files flow.</summary>
        public IFilesApi Files
        {
            get => _files ?? (_files = UnknownEnumValues.Tolerate(new FilesApi(Configuration)));
            internal set => _files = value;
        }

        /// <summary>
        /// FileTag document tagging. Returns a decorator whose upload calls
        /// use the helper transport, which rethrows a transport failure
        /// instead of returning a status-0 response and fails on an empty or
        /// unreadable 2xx body instead of returning null (see
        /// <see cref="FileTagApiWithTypedUploads"/>).
        /// The internal setter accepts any <see cref="IFileTagApi"/> unwrapped,
        /// for tests.
        /// </summary>
        public IFileTagApi FileTag
        {
            get => _fileTag ?? (_fileTag = new FileTagApiWithTypedUploads(Configuration));
            internal set => _fileTag = value;
        }

        /// <summary>Short-lived session tokens for browser embedding.</summary>
        public ISessionsApi Sessions
        {
            get => _sessions ?? (_sessions = UnknownEnumValues.Tolerate(new SessionsApi(Configuration)));
            internal set => _sessions = value;
        }

        /// <summary>Subscription plans and checkout.</summary>
        public ISubscriptionsApi Subscriptions
        {
            get => _subscriptions ?? (_subscriptions = UnknownEnumValues.Tolerate(new SubscriptionsApi(Configuration)));
            internal set => _subscriptions = value;
        }

        /// <summary>Usage, credit transactions and invoices.</summary>
        public IBillingApi Billing
        {
            get => _billing ?? (_billing = UnknownEnumValues.Tolerate(new BillingApi(Configuration)));
            internal set => _billing = value;
        }

        /// <summary>
        /// Webhook endpoints and their delivery log. These routes need the
        /// account-login token: build the client with <see cref="WithSessionToken"/>.
        /// An API key is refused.
        /// </summary>
        public IWebhooksApi Webhooks
        {
            get => _webhooks ?? (_webhooks = UnknownEnumValues.Tolerate(new WebhooksApi(Configuration)));
            internal set => _webhooks = value;
        }

        // ---- Stateful chat convenience ----

        /// <summary>
        /// Starts a stateful <see cref="GeminaChatConversation"/> that threads
        /// the server-issued <c>sessionId</c> across turns for you, so follow-up
        /// questions keep context. The full one-shot surface stays on
        /// <see cref="Chat"/>.
        /// </summary>
        /// <param name="endUserId">
        /// End-user id forwarded with each turn (API-key path only; on the
        /// session-token path the token's signed scope wins server-side).
        /// </param>
        public GeminaChatConversation Conversation(string endUserId = null)
        {
            return new GeminaChatConversation(Chat, endUserId);
        }

        /// <summary>
        /// The transport used by
        /// <see cref="ProcessDocumentAsync(GeminaDocumentSource, List{UploadExtractionTypeEnum}, ProcessDocumentOptions, CancellationToken)"/>
        /// for the multipart submit and result polling; see
        /// <see cref="DocumentTransport"/> for why these bypass the generated
        /// <c>DocumentApi</c> methods. Injectable in tests.
        /// </summary>
        internal IDocumentTransport Transport
        {
            get => _documentTransport ?? (_documentTransport = new DocumentTransport(Configuration));
            set => _documentTransport = value;
        }

        /// <summary>
        /// Processes a document stream end to end: submits it to the async
        /// endpoint, polls with backoff until a terminal status, and returns
        /// the typed result. See
        /// <see cref="ProcessDocumentAsync(GeminaDocumentSource, List{UploadExtractionTypeEnum}, ProcessDocumentOptions, CancellationToken)"/>.
        /// </summary>
        /// <param name="file">A readable stream of the document (image or PDF).</param>
        /// <param name="extractionTypes">Non-empty list of extractions to run.</param>
        /// <param name="options">Form-field and polling options.</param>
        /// <param name="cancellationToken">Cancels both the HTTP calls and the waits.</param>
        public Task<DocumentProcessingResultOutDTO> ProcessDocumentAsync(
            Stream file,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options = null,
            CancellationToken cancellationToken = default)
        {
            if (file == null)
            {
                throw new ArgumentNullException(nameof(file));
            }

            return ProcessDocumentAsync(GeminaDocumentSource.FromStream(file), extractionTypes, options, cancellationToken);
        }

        /// <summary>
        /// Processes a document end to end: submits it to the async endpoint
        /// (<c>POST /v1/documents/requests</c> for streams/files,
        /// <c>POST /v1/documents/requests/web</c> for URLs), polls
        /// <c>GET /v1/documents/results/{correlationId}</c> with exponential
        /// backoff and jitter until a terminal status, and returns the typed
        /// result.
        /// </summary>
        /// <remarks>
        /// Terminal semantics: <c>success</c>, <c>partial</c> and <c>empty</c>
        /// are returned (check <c>Status</c>); <c>failed</c> throws
        /// <see cref="GeminaProcessingException"/>; any other status, one this
        /// SDK doesn't know included, keeps polling (a submit without
        /// <c>Meta.CorrelationId</c> to poll on is a malformed response). Exceeding
        /// the polling deadline throws <see cref="GeminaTimeoutException"/>
        /// carrying the correlation id: resume with
        /// <see cref="WaitForProcessingResultAsync"/>.
        /// The submit response is read exactly as <see cref="SubmitDocumentAsync"/>
        /// reads it, then a non-terminal result is polled: the API's failed
        /// envelope, whatever its HTTP status (a 409 conflict, a 401 or 429
        /// among them, a 200) and with or without <c>meta</c>, throws
        /// <see cref="GeminaProcessingException"/> with
        /// <see cref="GeminaException.HttpStatus"/> and <see cref="GeminaException.ResponseBody"/>
        /// (for a non-2xx, the <c>ApiException</c> as <c>InnerException</c>);
        /// any other status outside 200–299 throws that <c>ApiException</c>;
        /// a 2xx body that is not a result throws the malformed-response
        /// <see cref="GeminaException"/>. The URL submit calls the generated
        /// <c>CreateWebDocumentProcessingRequestWithHttpInfoAsync</c>.
        /// </remarks>
        /// <param name="source">The document: <see cref="GeminaDocumentSource.FromStream"/>, <see cref="GeminaDocumentSource.FromFile"/> or <see cref="GeminaDocumentSource.FromUrl"/>.</param>
        /// <param name="extractionTypes">Non-empty list of extractions to run.</param>
        /// <param name="options">Form-field and polling options.</param>
        /// <param name="cancellationToken">Cancels both the HTTP calls and the waits.</param>
        public async Task<DocumentProcessingResultOutDTO> ProcessDocumentAsync(
            GeminaDocumentSource source,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options = null,
            CancellationToken cancellationToken = default)
        {
            CheckSubmitArguments(source, extractionTypes);
            options = options ?? new ProcessDocumentOptions();
            var stopwatch = Stopwatch.StartNew();

            var result = await PostDocumentAsync(
                source,
                extractionTypes,
                options,
                body => SubmitWebAsync(body, cancellationToken),
                (stream, fileName, externalId) => Transport.SubmitMultipartAsync(
                    stream, fileName, externalId, extractionTypes, options, cancellationToken)).ConfigureAwait(false);
            if (IsTerminal(result.Status))
            {
                return HandleTerminal(result);
            }

            var correlationId = result.Meta?.CorrelationId;
            if (!correlationId.HasValue)
            {
                throw new GeminaException(
                    "Malformed server response: non-terminal processing result without a correlationId to poll on.");
            }

            return await PollUntilTerminalAsync(correlationId.Value, result, options, stopwatch, cancellationToken)
                .ConfigureAwait(false);
        }

        /// <summary>
        /// Submits a document once and returns the accepted result without
        /// waiting, so you can save <c>Meta.CorrelationId</c> before you read
        /// the result yourself (<see cref="GetProcessingResultAsync"/>). The
        /// request is exactly <see cref="ProcessDocumentAsync(GeminaDocumentSource, List{UploadExtractionTypeEnum}, ProcessDocumentOptions, CancellationToken)"/>'s:
        /// the same endpoints, encoding and form-field options. It makes one
        /// submission, subject to the configured retry policy, and never polls.
        /// </summary>
        /// <remarks>
        /// Reuses <see cref="ProcessDocumentOptions"/>; its polling knobs
        /// (<c>TimeoutSeconds</c>, the intervals, <c>Delay</c>, <c>Random</c>)
        /// do not apply and are ignored.
        /// <list type="bullet">
        /// <item><c>success</c>, <c>partial</c> and <c>empty</c> are returned as they are.</item>
        /// <item>Any other status (<c>pending</c>, <c>in_process</c>, or one this
        /// SDK doesn't know) is returned when it carries <c>Meta.CorrelationId</c>;
        /// without one it throws <see cref="GeminaException"/> (malformed server
        /// response).</item>
        /// <item>The API's failed envelope (<c>status: "failed"</c> with an
        /// <c>errors</c> list of objects), whatever the HTTP status, throws
        /// <see cref="GeminaProcessingException"/> carrying the result; for a
        /// non-2xx, on either route, its <c>InnerException</c> is the
        /// <c>ApiException</c> the generated client builds for that response,
        /// with its status and headers.</item>
        /// <item>Any other status outside 200–299 throws the generated client's
        /// <c>ApiException</c>, a 3xx included.</item>
        /// <item>A 2xx body that is not a JSON object, says <c>failed</c>
        /// without an <c>errors</c> list of objects, or can't be read as a
        /// result throws <see cref="GeminaException"/> (malformed).</item>
        /// </list>
        /// The helper's exceptions carry the response's
        /// <see cref="GeminaException.HttpStatus"/> and exact
        /// <see cref="GeminaException.ResponseBody"/>.
        /// </remarks>
        /// <param name="source">The document: <see cref="GeminaDocumentSource.FromStream"/>, <see cref="GeminaDocumentSource.FromFile"/> or <see cref="GeminaDocumentSource.FromUrl"/>.</param>
        /// <param name="extractionTypes">Non-empty list of extractions to run.</param>
        /// <param name="options">Form-field options; the polling knobs are ignored.</param>
        /// <param name="cancellationToken">Cancels the request.</param>
        public async Task<DocumentProcessingResultOutDTO> SubmitDocumentAsync(
            GeminaDocumentSource source,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options = null,
            CancellationToken cancellationToken = default)
        {
            CheckSubmitArguments(source, extractionTypes);
            options = options ?? new ProcessDocumentOptions();

            return await PostDocumentAsync(
                source,
                extractionTypes,
                options,
                body => SubmitWebAsync(body, cancellationToken),
                async (stream, fileName, externalId) => SubmitResponses.Accept(
                    await Transport
                        .SendMultipartAsync(stream, fileName, externalId, extractionTypes, options, cancellationToken)
                        .ConfigureAwait(false),
                    DocumentTransport.SubmitMultipartOperation)).ConfigureAwait(false);
        }

        /// <summary>
        /// Adds extraction types to a document Gemina already stores, then polls
        /// until terminal and returns the typed result — the add-on twin of
        /// <see cref="ProcessDocumentAsync(GeminaDocumentSource, List{UploadExtractionTypeEnum}, ProcessDocumentOptions, CancellationToken)"/>
        /// for a document you uploaded earlier (via <c>ProcessDocumentAsync</c>,
        /// FileTag or an MCP tool), addressed by its id. No file is re-uploaded:
        /// the stored document is re-extracted with the new
        /// <paramref name="extractionTypes"/>. Billing and page limits apply per
        /// added type exactly as on an upload.
        /// </summary>
        /// <remarks>
        /// Reuses <see cref="ProcessDocumentOptions"/>; the upload-only
        /// <c>ExternalId</c> and <c>EndUserId</c> options do not apply and are
        /// ignored. Terminal semantics match <c>ProcessDocumentAsync</c>:
        /// <c>failed</c> throws <see cref="GeminaProcessingException"/> and the
        /// deadline throws <see cref="GeminaTimeoutException"/>. The add-on
        /// request itself is never retried — a rejected request (404 unknown
        /// document, 409 type already present, 410 content purged, 422
        /// <c>custom_template</c> without a template, 429 out of credits / over quota) throws
        /// <c>ApiException</c>.
        /// </remarks>
        /// <param name="documentId">The stored document's id.</param>
        /// <param name="extractionTypes">Non-empty list of types to add.</param>
        /// <param name="options">Per-extraction and polling options (upload-only fields ignored).</param>
        /// <param name="cancellationToken">Cancels both the HTTP calls and the waits.</param>
        public async Task<DocumentProcessingResultOutDTO> AddExtractionsAndWaitAsync(
            Guid documentId,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options = null,
            CancellationToken cancellationToken = default)
        {
            if (extractionTypes == null || extractionTypes.Count == 0)
            {
                throw new ArgumentException("extractionTypes must be a non-empty list.", nameof(extractionTypes));
            }

            options = options ?? new ProcessDocumentOptions();
            var stopwatch = Stopwatch.StartNew();

            var body = new AddExtractionsInDTO(
                correction: options.Correction,
                evaluation: options.Evaluation,
                extractionTypes: extractionTypes,
                includeCoordinates: options.IncludeCoordinates,
                modelType: options.ModelType,
                templateId: options.TemplateId,
                thinking: options.Thinking);

            // Route through DocumentTransport, the seam the tests inject. It
            // surfaces endpoint rejections (404/409/410/422/429) as a plain
            // ApiException, never mapping the error envelope to a terminal
            // failed result as the poll does — the add-on POST never returns
            // one.
            var submitted = await Transport
                .AddExtractionsAsync(documentId, body, cancellationToken)
                .ConfigureAwait(false);

            // The add-on's PollCorrelationId is the document's owning
            // correlation, so the existing results endpoint and poll loop apply
            // unchanged.
            return await PollUntilTerminalAsync(submitted.PollCorrelationId, null, options, stopwatch, cancellationToken)
                .ConfigureAwait(false);
        }

        /// <summary>
        /// Waits for the result of a request submitted earlier, by its
        /// correlation id (from <see cref="SubmitDocumentAsync"/>'s
        /// <c>Meta.CorrelationId</c>, or a <see cref="GeminaTimeoutException"/>),
        /// and returns the typed result. Nothing is submitted.
        /// </summary>
        /// <remarks>
        /// The same wait as <see cref="ProcessDocumentAsync(GeminaDocumentSource, List{UploadExtractionTypeEnum}, ProcessDocumentOptions, CancellationToken)"/>'s,
        /// from a deadline that starts at this call: a first wait, then
        /// <c>GET /v1/documents/results/{correlationId}</c> with exponential
        /// backoff and jitter. <c>success</c>, <c>partial</c> and <c>empty</c> are
        /// returned; any other status, one this SDK doesn't know included,
        /// keeps polling; <c>failed</c> (also when served as an HTTP 500) throws
        /// <see cref="GeminaProcessingException"/>; the deadline throws
        /// <see cref="GeminaTimeoutException"/> carrying the id and the last
        /// result polled (null when no poll succeeded). A correlation that is
        /// missing or not this API key's (the API's 404 with error code
        /// <c>CORRELATION_NOT_FOUND_ERROR</c>), or an API key or source IP the
        /// API rejects (its 403 with <c>ACCESS_DENIED_ERROR</c> or
        /// <c>IP_NOT_ALLOWED</c>), throws that
        /// <see cref="ApiException"/> at once, unretried. Transient failures are
        /// retried; after 3 in a row the last is rethrown unchanged.
        /// Reuses <see cref="ProcessDocumentOptions"/>: only its polling knobs
        /// (<c>TimeoutSeconds</c>, the intervals, <c>Delay</c>, <c>Random</c>)
        /// apply.
        /// </remarks>
        /// <param name="correlationId">The processing request's correlation id.</param>
        /// <param name="options">Polling options; the form fields are ignored.</param>
        /// <param name="cancellationToken">Cancels both the HTTP calls and the waits.</param>
        public Task<DocumentProcessingResultOutDTO> WaitForProcessingResultAsync(
            Guid correlationId,
            ProcessDocumentOptions options = null,
            CancellationToken cancellationToken = default)
        {
            return PollUntilTerminalAsync(
                correlationId, null, options ?? new ProcessDocumentOptions(), Stopwatch.StartNew(), cancellationToken);
        }

        /// <summary>
        /// Waits until one document can be searched and asked about, and
        /// returns the query metadata that says so (<c>IndexingState</c> is
        /// <c>Ready</c>). Readiness is per exact scope: every document with
        /// this <paramref name="externalId"/> and end-user id.
        /// </summary>
        /// <remarks>
        /// Each attempt is one structured retrieval query
        /// (<c>Retrieval.RetrievalQueryAsync</c>, <c>limit: 1</c>, filters
        /// <c>externalId</c> and <c>endUserId</c>), on the same schedule as
        /// <see cref="WaitForProcessingResultAsync"/>, and counts against the
        /// retrieval rate limit. The API reports readiness only for a scope with
        /// an end-user id, and the end user is stored from the upload: submit
        /// the document with <see cref="ProcessDocumentOptions.EndUserId"/>
        /// (document submits take an API key and read the end user from the
        /// request). Then pass the same <paramref name="endUserId"/> here, or
        /// leave it null only on a client whose session token is pinned to
        /// that end user, which supplies it on this query. A document uploaded
        /// without an end-user id never matches, and a pair that matches no
        /// document reads <c>preparing</c> until the deadline.
        /// <list type="bullet">
        /// <item><c>preparing</c>: waits and queries again.</item>
        /// <item><c>unavailable</c> (a failed extraction, no indexable content,
        /// or indexing skipped) throws <see cref="GeminaIndexingException"/> at
        /// once, reason <c>unavailable</c>: readiness failed for this scope.
        /// Ordinary search over results already indexed may still work.</item>
        /// <item>No state (the query had no end-user id) throws at once, reason
        /// <c>no_state</c>; a state this SDK doesn't know, reason
        /// <c>unknown_state</c>.</item>
        /// <item>A response without <c>meta</c> throws the malformed-response
        /// <see cref="GeminaException"/> at once.</item>
        /// <item>The deadline throws reason <c>timeout</c>, with the last
        /// metadata read.</item>
        /// </list>
        /// A failing query (a 429, a 5xx, a refused connection) is retried like
        /// a poll; after 3 in a row the last error is rethrown unchanged. An
        /// HTTP client timeout is an <see cref="OperationCanceledException"/>
        /// and is not retried. Reuses <see cref="ProcessDocumentOptions"/>: only
        /// its polling knobs apply. An empty <paramref name="externalId"/>
        /// faults the returned task with <see cref="ArgumentException"/>.
        /// </remarks>
        /// <param name="externalId">The document's external id, as it was submitted.</param>
        /// <param name="endUserId">The end-user id it was uploaded with; null only on a client whose session token is pinned to that end user.</param>
        /// <param name="options">Polling options; the form fields are ignored.</param>
        /// <param name="cancellationToken">Cancels both the HTTP calls and the waits.</param>
        public async Task<QueryMetaDTO> WaitForIndexingReadyAsync(
            string externalId,
            string endUserId = null,
            ProcessDocumentOptions options = null,
            CancellationToken cancellationToken = default)
        {
            if (string.IsNullOrEmpty(externalId))
            {
                throw new ArgumentException("externalId must be a non-empty string.", nameof(externalId));
            }

            options = options ?? new ProcessDocumentOptions();
            var query = new RetrievalQueryInDTO(
                filters: new RetrievalFiltersDTO(endUserId: endUserId, externalId: externalId),
                limit: 1,
                mode: RetrievalQueryInDTO.ModeEnum.Structured);
            var scope = endUserId == null
                ? $"externalId \"{externalId}\" (end user from the pinned session token)"
                : $"externalId \"{externalId}\", endUserId \"{endUserId}\"";

            var reading = await PollAsync(
                token => ReadIndexingStateAsync(query, token),
                read => IsIndexingReady(read, scope, externalId, endUserId),
                read => new GeminaIndexingException(
                    GeminaIndexingReason.Timeout,
                    $"Timed out after {options.TimeoutSeconds}s waiting for {scope} to be ready to search "
                    + $"(last indexingState: {read.Meta?.IndexingState?.ToString() ?? "none"}). A scope that matches "
                    + "no document reads preparing until the deadline.",
                    externalId,
                    endUserId,
                    read.Meta),
                default,
                options,
                Stopwatch.StartNew(),
                cancellationToken).ConfigureAwait(false);
            return reading.Meta;
        }

        /// <summary>
        /// One readiness query: its <c>meta</c>, or, for a 2xx JSON object
        /// without one or a 2xx JSON <c>null</c> (the model requires
        /// <c>meta</c>, so the typed call throws), null and that call's
        /// <see cref="ApiException"/>, which <see cref="IsIndexingReady"/>
        /// turns into the malformed-response error outside the poll's retry.
        /// Any other failure propagates and is retried.
        /// </summary>
        private async Task<(QueryMetaDTO Meta, ApiException NoMeta)> ReadIndexingStateAsync(
            RetrievalQueryInDTO query, CancellationToken cancellationToken)
        {
            try
            {
                var response = await Retrieval
                    .RetrievalQueryAsync(query, cancellationToken: cancellationToken)
                    .ConfigureAwait(false);
                return (response.Meta, null);
            }
            catch (ApiException ex) when (
                ex.ErrorCode >= 200 && ex.ErrorCode <= 299 && HasNoMeta(SubmitResponses.ParseToken(ex.ErrorContent as string)))
            {
                return (null, ex);
            }
        }

        /// <summary>Whether a readiness response body is JSON <c>null</c>, or a JSON object whose <c>meta</c> is missing or null.</summary>
        private static bool HasNoMeta(JToken body)
        {
            return body?.Type == JTokenType.Null
                || (body is JObject response && (response["meta"] == null || response["meta"].Type == JTokenType.Null));
        }

        /// <summary>
        /// <see cref="WaitForIndexingReadyAsync"/>'s decision on one query's
        /// metadata: true when ready, false while preparing; any state that
        /// can't become ready throws <see cref="GeminaIndexingException"/>, and
        /// a response without <c>meta</c> the malformed-response
        /// <see cref="GeminaException"/>.
        /// </summary>
        private static bool IsIndexingReady(
            (QueryMetaDTO Meta, ApiException NoMeta) reading, string scope, string externalId, string endUserId)
        {
            var meta = reading.Meta;
            if (meta == null)
            {
                const string reason = "the retrieval query response has no meta";
                throw reading.NoMeta == null
                    ? SubmitResponses.Malformed(reason, null)
                    : SubmitResponses.Malformed(
                        reason, reading.NoMeta.ErrorCode, reading.NoMeta.ErrorContent as string, reading.NoMeta);
            }

            switch (meta.IndexingState)
            {
                case QueryMetaDTO.IndexingStateEnum.Ready:
                    return true;
                case QueryMetaDTO.IndexingStateEnum.Preparing:
                    return false;
                case QueryMetaDTO.IndexingStateEnum.Unavailable:
                    throw new GeminaIndexingException(
                        GeminaIndexingReason.Unavailable,
                        $"{scope} will not become searchable: a failed extraction, no indexable content, "
                        + "or indexing skipped.",
                        externalId,
                        endUserId,
                        meta);
                case null:
                    throw new GeminaIndexingException(
                        GeminaIndexingReason.NoState,
                        $"The query for {scope} reported no indexingState: the API reports it only for an "
                        + "exact externalId with an endUserId. Upload the document with EndUserId, then pass "
                        + "that endUserId, or wait from a client whose session token is pinned to that end user.",
                        externalId,
                        endUserId,
                        meta);
                default:
                    throw new GeminaIndexingException(
                        GeminaIndexingReason.UnknownState,
                        $"The query for {scope} reported an indexingState this SDK does not know "
                        + $"({meta.IndexingState}); a newer SDK may read it.",
                        externalId,
                        endUserId,
                        meta);
            }
        }

        /// <summary>
        /// Polls <c>GET /v1/documents/results/{correlationId}</c> until a
        /// terminal status, on <see cref="PollAsync{T}"/>'s schedule. Shared by
        /// <see cref="ProcessDocumentAsync(GeminaDocumentSource, List{UploadExtractionTypeEnum}, ProcessDocumentOptions, CancellationToken)"/>,
        /// <see cref="AddExtractionsAndWaitAsync"/> and
        /// <see cref="WaitForProcessingResultAsync"/>. <paramref name="initialResult"/>
        /// seeds the value carried by <see cref="GeminaTimeoutException"/> if the
        /// deadline passes before the first successful poll (the submit result
        /// for uploads; <c>null</c> otherwise). <paramref name="stopwatch"/>
        /// starts the timeout clock at the caller's start, so for an upload the
        /// deadline covers submit + poll.
        /// </summary>
        private async Task<DocumentProcessingResultOutDTO> PollUntilTerminalAsync(
            Guid correlationId,
            DocumentProcessingResultOutDTO initialResult,
            ProcessDocumentOptions options,
            Stopwatch stopwatch,
            CancellationToken cancellationToken)
        {
            var result = await PollAsync(
                token => Transport.GetResultAsync(correlationId, token),
                polled => IsTerminal(polled.Status),
                last => new GeminaTimeoutException(correlationId, last, options.TimeoutSeconds),
                initialResult,
                options,
                stopwatch,
                cancellationToken,
                IsFinalPollFailure).ConfigureAwait(false);
            return HandleTerminal(result);
        }

        /// <summary>
        /// Whether a failed poll is final (<see cref="SubmitResponses.IsFinalPollFailure"/>):
        /// the lookup 404 or the API key's 403, either of which ends the wait at once, by policy.
        /// </summary>
        private static bool IsFinalPollFailure(Exception pollFailure)
        {
            return pollFailure is ApiException http
                && SubmitResponses.IsFinalPollFailure(http.ErrorCode, http.ErrorContent as string);
        }

        /// <summary>
        /// The wait schedule every waiting helper shares (contract §2 steps 2
        /// and 3): wait <c>InitialIntervalSeconds</c> (capped by
        /// <c>MaxIntervalSeconds</c>), growing ×1.5 per attempt up to
        /// <c>MaxIntervalSeconds</c>, each wait jittered by [0.8, 1.2] and cut
        /// to the time left; then <paramref name="poll"/>, until
        /// <paramref name="isDone"/> says so. <paramref name="isDone"/> runs
        /// outside the retry, so a verdict it throws propagates at once.
        /// </summary>
        /// <remarks>
        /// The deadline is checked before each wait and again before each
        /// request, so no request starts after it; each request gets a token
        /// that also fires when the time left runs out, and a request cut off
        /// that way (the caller's own token not cancelled) is the deadline.
        /// Past the deadline, throws <paramref name="timeoutError"/> for the
        /// last value polled (<paramref name="initial"/> before any). A failed
        /// poll is retried on the same schedule; after 3 in a row its error is
        /// rethrown unchanged, unless the deadline passed during it. A
        /// <see cref="GeminaProcessingException"/> (a terminal failed result),
        /// a failure <paramref name="isFinalFailure"/> accepts (rethrown
        /// unchanged at once, deadline or not) and cancellation are never
        /// retried. Time spent is the stopwatch's,
        /// plus whatever an injected <c>Delay</c> returned sooner than asked
        /// (never in production), so a test's fake delay meets the deadline
        /// as a real one would.
        /// </remarks>
        private static async Task<T> PollAsync<T>(
            Func<CancellationToken, Task<T>> poll,
            Func<T, bool> isDone,
            Func<T, Exception> timeoutError,
            T initial,
            ProcessDocumentOptions options,
            Stopwatch stopwatch,
            CancellationToken cancellationToken,
            Func<Exception, bool> isFinalFailure = null)
        {
            var timeout = TimeSpan.FromSeconds(options.TimeoutSeconds);
            var last = initial;
            var delay = options.Delay ?? DefaultDelayAsync;
            var random = options.Random ?? NextSharedRandom;
            var nominalIntervalSeconds = Math.Min(options.InitialIntervalSeconds, options.MaxIntervalSeconds);
            var consecutivePollFailures = 0;
            var unwaitedTime = TimeSpan.Zero;

            TimeSpan Remaining() => timeout - (stopwatch.Elapsed + unwaitedTime);

            while (true)
            {
                var remaining = Remaining();
                if (remaining <= TimeSpan.Zero)
                {
                    throw timeoutError(last);
                }

                var jitter = 0.8 + (random() * 0.4);
                var wait = TimeSpan.FromSeconds(nominalIntervalSeconds * jitter);
                if (wait > remaining)
                {
                    wait = remaining;
                }

                nominalIntervalSeconds = Math.Min(nominalIntervalSeconds * 1.5, options.MaxIntervalSeconds);

                var waitStarted = stopwatch.Elapsed;
                await delay(wait, cancellationToken).ConfigureAwait(false);
                var waited = stopwatch.Elapsed - waitStarted;
                if (waited < wait)
                {
                    unwaitedTime += wait - waited;
                }

                remaining = Remaining();
                if (remaining <= TimeSpan.Zero)
                {
                    throw timeoutError(last);
                }

                using (var attempt = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
                {
                    // CancelAfter takes at most int.MaxValue ms (about 24.8 days);
                    // a longer deadline leaves the request unbounded.
                    if (remaining.TotalMilliseconds <= int.MaxValue)
                    {
                        attempt.CancelAfter(remaining);
                    }

                    try
                    {
                        last = await poll(attempt.Token).ConfigureAwait(false);
                        consecutivePollFailures = 0;
                    }
                    catch (GeminaProcessingException)
                    {
                        // Terminal failed (delivered as an HTTP error whose body
                        // is the result, contract §2.4a) — not a transient blip.
                        throw;
                    }
                    catch (OperationCanceledException) when (
                        attempt.IsCancellationRequested && !cancellationToken.IsCancellationRequested)
                    {
                        // The time left ran out during the request: the deadline.
                        throw timeoutError(last);
                    }
                    catch (OperationCanceledException)
                    {
                        // Caller cancellation (or the HTTP client's own timeout)
                        // is not a poll failure.
                        throw;
                    }
                    catch (Exception ex) when (isFinalFailure != null && isFinalFailure(ex))
                    {
                        // No later poll can succeed (the lookup 404, the API
                        // key's 403): not a transient blip, and not the deadline.
                        throw;
                    }
                    catch (Exception)
                    {
                        // Transient poll failure (contract §2 step 3): the work is
                        // already accepted, so a blip must not abandon the wait.
                        // A failure that ended past the deadline is the deadline;
                        // otherwise keep polling on the same backoff schedule,
                        // and rethrow the 3rd failure in a row unchanged.
                        if (Remaining() <= TimeSpan.Zero)
                        {
                            throw timeoutError(last);
                        }

                        consecutivePollFailures++;
                        if (consecutivePollFailures >= 3)
                        {
                            throw;
                        }

                        continue;
                    }
                }

                if (isDone(last))
                {
                    return last;
                }
            }
        }

        /// <summary>
        /// Fetches the current processing result for a correlation id (one
        /// poll, no waiting); to wait again after a
        /// <see cref="GeminaTimeoutException"/>, use
        /// <see cref="WaitForProcessingResultAsync"/>. Check <c>Status</c> on the
        /// returned result; <c>pending</c>/<c>in_process</c> mean it is still
        /// running.
        /// </summary>
        /// <remarks>
        /// Reads the same response as the generated
        /// <c>Documents.GetDocumentProcessingResultByCorrelationIdAsync</c>,
        /// with the waiting helpers' error mapping: a terminal <c>failed</c>
        /// result (usually served as an HTTP 500) throws
        /// <see cref="GeminaProcessingException"/> carrying the result, where
        /// the generated call throws a plain <c>ApiException</c>. A correlation
        /// that is missing or not this API key's (the 404 with error code
        /// <c>CORRELATION_NOT_FOUND_ERROR</c>) or an API key or source IP the
        /// API rejects (the 403 with <c>ACCESS_DENIED_ERROR</c> or
        /// <c>IP_NOT_ALLOWED</c>) throws that plain
        /// <c>ApiException</c>, as the generated call does. An
        /// extraction's <c>Meta.PurgeReason</c> is null until its content is
        /// purged.
        /// </remarks>
        /// <param name="correlationId">The processing request's correlation id.</param>
        /// <param name="cancellationToken">Cancels the request.</param>
        public Task<DocumentProcessingResultOutDTO> GetProcessingResultAsync(
            Guid correlationId,
            CancellationToken cancellationToken = default)
        {
            return Transport.GetResultAsync(correlationId, cancellationToken);
        }

        private static void CheckSubmitArguments(
            GeminaDocumentSource source, List<UploadExtractionTypeEnum> extractionTypes)
        {
            if (source == null)
            {
                throw new ArgumentNullException(nameof(source));
            }

            if (extractionTypes == null || extractionTypes.Count == 0)
            {
                throw new ArgumentException("extractionTypes must be a non-empty list.", nameof(extractionTypes));
            }
        }

        /// <summary>
        /// The one submit POST, shared by <see cref="ProcessDocumentAsync(GeminaDocumentSource, List{UploadExtractionTypeEnum}, ProcessDocumentOptions, CancellationToken)"/>
        /// and <see cref="SubmitDocumentAsync"/>: builds the URL submit's body,
        /// or opens the file with its real name, and hands it to the caller's
        /// send, which reads the response its own way.
        /// </summary>
        private static async Task<DocumentProcessingResultOutDTO> PostDocumentAsync(
            GeminaDocumentSource source,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options,
            Func<WebDocumentUploadInDTO, Task<DocumentProcessingResultOutDTO>> sendUrl,
            Func<Stream, string, string, Task<DocumentProcessingResultOutDTO>> sendFile)
        {
            // The submit endpoints require external_id; generate one when the caller has none.
            var externalId = options.ExternalId ?? Guid.NewGuid().ToString();

            if (source.IsUrl)
            {
                return await sendUrl(new WebDocumentUploadInDTO(
                    correction: options.Correction,
                    endUserId: options.EndUserId,
                    evaluation: options.Evaluation,
                    externalId: externalId,
                    extractionTypes: extractionTypes,
                    includeCoordinates: options.IncludeCoordinates,
                    modelType: options.ModelType,
                    templateId: options.TemplateId,
                    thinking: options.Thinking,
                    url: source.Url)).ConfigureAwait(false);
            }

            // FromFile sources open (and own) a FileStream here so the real
            // filename travels with the multipart part.
            var stream = source.Stream;
            var ownsStream = false;
            if (stream == null)
            {
                stream = new FileStream(source.FilePath, FileMode.Open, FileAccess.Read);
                ownsStream = true;
            }

            string fileName = null;
            if (source.FilePath != null)
            {
                fileName = Path.GetFileName(source.FilePath);
            }
            else if (stream is FileStream fileStream)
            {
                fileName = Path.GetFileName(fileStream.Name);
            }

            try
            {
                return await sendFile(stream, fileName, externalId).ConfigureAwait(false);
            }
            finally
            {
                if (ownsStream)
                {
                    stream.Dispose();
                }
            }
        }

        /// <summary>
        /// The URL submit of <see cref="ProcessDocumentAsync(GeminaDocumentSource, List{UploadExtractionTypeEnum}, ProcessDocumentOptions, CancellationToken)"/>
        /// and <see cref="SubmitDocumentAsync"/>: the generated
        /// <c>CreateWebDocumentProcessingRequestWithHttpInfoAsync</c>, read
        /// through its status and raw content with the submit rule. A 2xx with no raw
        /// content (an injected <see cref="IDocumentApi"/> or
        /// <see cref="IAsynchronousClient"/> returned only a result) is read
        /// without response details; any other status keeps its status and
        /// headers, raw content or not.
        /// </summary>
        private async Task<DocumentProcessingResultOutDTO> SubmitWebAsync(
            WebDocumentUploadInDTO body, CancellationToken cancellationToken)
        {
            ApiResponse<DocumentProcessingResultOutDTO> response;
            try
            {
                response = await Documents
                    .CreateWebDocumentProcessingRequestWithHttpInfoAsync(body, cancellationToken: cancellationToken)
                    .ConfigureAwait(false);
            }
            catch (ApiException ex)
            {
                ThrowIfFailedEnvelope(ex);
                throw;
            }

            if ((int)response.StatusCode == 0)
            {
                // No response arrived. The default ApiClient rethrows such a
                // failure itself; an injected IAsynchronousClient can still
                // return status 0, which is not a response to classify.
                throw new ApiException(0, $"Error calling {SubmitWebOperation}: {response.ErrorText}");
            }

            var status = (int)response.StatusCode;
            if (response.RawContent == null && status >= 200 && status <= 299)
            {
                return SubmitResponses.Accept(response.Data, null);
            }

            return SubmitResponses.Accept(
                new SubmitResponse(status, response.RawContent, response.Headers),
                SubmitWebOperation);
        }

        /// <summary>
        /// A URL submit's HTTP error that is the API's failed envelope (contract
        /// §2 rule 1, any status, <c>meta</c> null or not) throws
        /// <see cref="GeminaProcessingException"/> with the response and
        /// <paramref name="error"/> as its <c>InnerException</c>; for any other
        /// error this returns and the caller rethrows it. Shared by both
        /// submits' URL routes.
        /// </summary>
        private static void ThrowIfFailedEnvelope(ApiException error)
        {
            var failure = SubmitResponses.FailedEnvelopeException(error.ErrorCode, error.ErrorContent as string, error);
            if (failure != null)
            {
                throw failure;
            }
        }

        /// <summary>
        /// The terminal statuses (contract §2): <c>success</c>, <c>partial</c>,
        /// <c>empty</c> and <c>failed</c>. Any other (<c>pending</c>,
        /// <c>in_process</c>, or one this SDK doesn't know) keeps polling.
        /// </summary>
        private static bool IsTerminal(ResponseStatus status)
        {
            switch (status)
            {
                case ResponseStatus.Success:
                case ResponseStatus.Partial:
                case ResponseStatus.Empty:
                case ResponseStatus.Failed:
                    return true;
                default:
                    return false;
            }
        }

        private static DocumentProcessingResultOutDTO HandleTerminal(DocumentProcessingResultOutDTO result)
        {
            if (result.Status == ResponseStatus.Failed)
            {
                throw new GeminaProcessingException(result);
            }

            // success, partial and empty all carry usable data/meta — callers check Status.
            return result;
        }

        private static Task DefaultDelayAsync(TimeSpan wait, CancellationToken cancellationToken)
        {
            return Task.Delay(wait, cancellationToken);
        }

        private static double NextSharedRandom()
        {
            lock (SharedRandom)
            {
                return SharedRandom.NextDouble();
            }
        }
    }
}
