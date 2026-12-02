using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Gemina.Sdk.Client;
using Gemina.Sdk.Model;
using Newtonsoft.Json;
using RestSharp;

namespace Gemina.Sdk
{
    /// <summary>
    /// Internal transport seam for the document submit + poll flow,
    /// injectable in tests.
    /// </summary>
    internal interface IDocumentTransport
    {
        /// <summary>
        /// Submits the document to <c>POST /api/v1/documents/requests</c>
        /// (multipart) for <c>ProcessDocumentAsync</c> and reads the response
        /// with <c>SubmitDocumentAsync</c>'s rule
        /// (<see cref="SubmitResponses.Accept(SubmitResponse, string)"/>).
        /// </summary>
        Task<DocumentProcessingResultOutDTO> SubmitMultipartAsync(
            Stream file,
            string fileName,
            string externalId,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options,
            CancellationToken cancellationToken);

        /// <summary>
        /// Sends the same request as <see cref="SubmitMultipartAsync"/> and
        /// returns the response as received, whatever its status. Pure
        /// transport failures (no response) are rethrown.
        /// </summary>
        Task<SubmitResponse> SendMultipartAsync(
            Stream file,
            string fileName,
            string externalId,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options,
            CancellationToken cancellationToken);

        /// <summary>Polls <c>GET /api/v1/documents/results/{correlationId}</c>.</summary>
        Task<DocumentProcessingResultOutDTO> GetResultAsync(
            Guid correlationId,
            CancellationToken cancellationToken);

        /// <summary>Adds extraction types to a stored document via <c>POST /api/v1/documents/{documentId}/extractions</c>.</summary>
        Task<DocumentAddExtractionsOutDTO> AddExtractionsAsync(
            Guid documentId,
            AddExtractionsInDTO body,
            CancellationToken cancellationToken);
    }

    /// <summary>
    /// Hand-rolled transport for the two document-processing calls the
    /// generated client gets wrong, reusing the same RestSharp stack and
    /// <see cref="IReadableConfiguration"/> (base path, auth, user-agent,
    /// timeout, proxy, certificates):
    ///
    /// 1. <b>Multipart submit</b> — the API (FastAPI <c>List[...] = Form(...)</c>)
    ///    requires REPEATED <c>extraction_types</c> form fields.
    ///    <c>DocumentApi.CreateDocumentProcessingRequestAsync</c> cannot produce
    ///    that shape: <c>RequestOptions.FormParameters</c> is a
    ///    <c>Dictionary&lt;string, string&gt;</c> (no repeated keys) and the generated
    ///    code JSON-serializes the whole list into a single field, which the
    ///    server rejects with a 422.
    ///
    /// 2. <b>Result polling</b> — a terminal <c>failed</c> result usually
    ///    arrives as an HTTP 500 whose body is the result (contract §2.4a).
    ///    The generated <c>GetDocumentProcessingResultByCorrelationIdAsync</c>
    ///    turns that into a plain <see cref="ApiException"/>; this transport
    ///    throws <see cref="GeminaProcessingException"/> carrying the parsed
    ///    result, and rethrows pure transport failures instead of returning a
    ///    status-0 response. It reads every body with
    ///    <see cref="SerializerSettings"/>, so an enum value the API adds later
    ///    reads as <c>UnknownDefaultOpenApi</c> (contract §6).
    /// </summary>
    internal sealed class DocumentTransport : IDocumentTransport
    {
        private const string SubmitPath = "/api/v1/documents/requests";
        private const string ResultPathTemplate = "/api/v1/documents/results/{0}";
        private const string AddExtractionsPathTemplate = "/api/v1/documents/{0}/extractions";

        /// <summary>The generated operation the multipart submit stands in for, named in its errors.</summary>
        internal const string SubmitMultipartOperation = "CreateDocumentProcessingRequest";

        // Mirrors the generated ApiClient's serializer settings, with the
        // unknown-enum contract resolver. Internal so that FileTagTransport
        // reads its results the same way, and GeminaWebhooks reads a
        // webhook's result exactly as polling does.
        internal static readonly JsonSerializerSettings SerializerSettings = new JsonSerializerSettings
        {
            ConstructorHandling = ConstructorHandling.AllowNonPublicDefaultConstructor,
            // Reads an enum value the API added later as UnknownDefaultOpenApi.
            ContractResolver = UnknownEnumValues.NewContractResolver(),
        };

        private readonly IReadableConfiguration _configuration;

        internal DocumentTransport(IReadableConfiguration configuration)
        {
            _configuration = configuration;
        }

        /// <inheritdoc />
        public async Task<DocumentProcessingResultOutDTO> SubmitMultipartAsync(
            Stream file,
            string fileName,
            string externalId,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options,
            CancellationToken cancellationToken)
        {
            var response = await SendMultipartAsync(file, fileName, externalId, extractionTypes, options, cancellationToken)
                .ConfigureAwait(false);

            // The submit reads the response as SubmitDocumentAsync does (contract
            // §2 rules 1-4): any status outside 200-299 is an error, a failed
            // envelope (meta or not) the processing error, and a 2xx body that is
            // not a result the malformed-response error. The poll keeps
            // HandleResponse's reading, so a 401/429 envelope while polling stays
            // transient.
            return SubmitResponses.Accept(response, SubmitMultipartOperation);
        }

        /// <inheritdoc />
        public async Task<SubmitResponse> SendMultipartAsync(
            Stream file,
            string fileName,
            string externalId,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options,
            CancellationToken cancellationToken)
        {
            var request = NewMultipartRequest(file, fileName, externalId, extractionTypes, options);
            var response = await SendAsync(request, cancellationToken).ConfigureAwait(false);
            return new SubmitResponse((int)response.StatusCode, response.Content, ResponseHeaders(response));
        }

        /// <summary>The multipart submit request: one form field per extraction type, then the file part.</summary>
        private RestRequest NewMultipartRequest(
            Stream file,
            string fileName,
            string externalId,
            List<UploadExtractionTypeEnum> extractionTypes,
            ProcessDocumentOptions options)
        {
            var request = NewRequest(SubmitPath, Method.Post);
            request.AlwaysMultipartFormData = true;

            request.AddParameter("external_id", externalId);
            foreach (var extractionType in extractionTypes)
            {
                // One field per value — the repeated-form-field shape FastAPI expects.
                request.AddParameter("extraction_types", ClientUtils.ParameterToString(extractionType, _configuration));
            }

            if (options.Correction.HasValue)
            {
                request.AddParameter("correction", ClientUtils.ParameterToString(options.Correction.Value, _configuration));
            }

            if (options.EndUserId != null)
            {
                request.AddParameter("end_user_id", options.EndUserId);
            }

            if (options.Evaluation.HasValue)
            {
                request.AddParameter("evaluation", ClientUtils.ParameterToString(options.Evaluation.Value, _configuration));
            }

            if (options.IncludeCoordinates.HasValue)
            {
                request.AddParameter("include_coordinates", ClientUtils.ParameterToString(options.IncludeCoordinates.Value, _configuration));
            }

            if (options.ModelType.HasValue)
            {
                request.AddParameter("model_type", ClientUtils.ParameterToString(options.ModelType.Value, _configuration));
            }

            if (options.TemplateId.HasValue)
            {
                request.AddParameter("template_id", options.TemplateId.Value.ToString());
            }

            if (options.Thinking.HasValue)
            {
                request.AddParameter("thinking", ClientUtils.ParameterToString(options.Thinking.Value, _configuration));
            }

            var bytes = ClientUtils.ReadAsBytes(file);
            var contentType = MediaTypeResolver.ResolveContentTypeAndFileName(bytes, ref fileName);
            // filename* carries a non-ASCII name as UTF-8; RestSharp sends only an
            // RFC 2047 filename by default, which the API stores literally.
            request.AddFile("file", bytes, fileName, contentType, new FileParameterOptions { DisableFilenameStar = false });

            return request;
        }

        /// <inheritdoc />
        public Task<DocumentProcessingResultOutDTO> GetResultAsync(
            Guid correlationId,
            CancellationToken cancellationToken)
        {
            var request = NewRequest(string.Format(ResultPathTemplate, correlationId), Method.Get);
            return ExecuteAsync(request, "GetDocumentProcessingResultByCorrelationId", cancellationToken);
        }

        /// <inheritdoc />
        public async Task<DocumentAddExtractionsOutDTO> AddExtractionsAsync(
            Guid documentId,
            AddExtractionsInDTO body,
            CancellationToken cancellationToken)
        {
            var request = NewRequest(string.Format(AddExtractionsPathTemplate, documentId), Method.Post);
            // Serialize with the tolerant Newtonsoft settings so the wire names
            // are camelCase (matching the API), independent of RestSharp's own
            // serializer.
            request.AddStringBody(JsonConvert.SerializeObject(body, SerializerSettings), ContentType.Json);

            // Pure transport failures (DNS, TLS, connect) are rethrown by SendAsync.
            var response = await SendAsync(request, cancellationToken).ConfigureAwait(false);

            var statusCode = (int)response.StatusCode;
            if (statusCode >= 400)
            {
                // The add-on POST dispatches async work; it never returns a
                // terminal `failed` processing result. Every 4xx/5xx here is
                // an endpoint rejection (404/409/410/422/402/429) — surface
                // it as a plain ApiException, never a GeminaProcessingException
                // (the generic error envelope also carries status="failed").
                throw HttpError(statusCode, response.Content, ResponseHeaders(response), "AddDocumentExtractions");
            }

            if (string.IsNullOrEmpty(response.Content))
            {
                throw new GeminaException(
                    $"Malformed server response: HTTP {statusCode} from AddDocumentExtractions with an empty body.");
            }

            // Read with the shared settings, so an enum value the API adds
            // later does not fail the response (contract §6).
            var result = JsonConvert.DeserializeObject<DocumentAddExtractionsOutDTO>(
                response.Content, SerializerSettings);
            if (result == null)
            {
                throw new GeminaException(
                    "Malformed server response: could not parse the AddDocumentExtractions response.");
            }

            return result;
        }

        private RestRequest NewRequest(string path, Method method)
        {
            var request = new RestRequest(path, method);

            // Configuration-level default headers (custom routing / tenant /
            // tracing) go on FIRST; the reserved headers below then take
            // precedence via AddOrUpdateHeader. RestSharp's AddHeader appends
            // rather than replaces, so setting the reserved headers first and
            // the defaults after would let a colliding default emit a duplicate
            // (multi-value) Accept / auth header and break the request.
            if (_configuration.DefaultHeaders != null)
            {
                foreach (var header in _configuration.DefaultHeaders)
                {
                    request.AddHeader(header.Key, header.Value);
                }
            }

            request.AddOrUpdateHeader("Accept", "application/json");

            var apiKey = _configuration.GetApiKeyWithPrefix("X-API-Key");
            if (!string.IsNullOrEmpty(apiKey))
            {
                request.AddOrUpdateHeader("X-API-Key", apiKey);
            }

            if (!string.IsNullOrEmpty(_configuration.AccessToken))
            {
                request.AddOrUpdateHeader("Authorization", "Bearer " + _configuration.AccessToken);
            }

            return request;
        }

        private async Task<DocumentProcessingResultOutDTO> ExecuteAsync(
            RestRequest request, string operationName, CancellationToken cancellationToken)
        {
            var response = await SendAsync(request, cancellationToken).ConfigureAwait(false);
            return HandleResponse((int)response.StatusCode, response.Content, ResponseHeaders(response), operationName);
        }

        /// <summary>
        /// Sends <paramref name="request"/> on a client built from the shared
        /// configuration and returns the response, whatever its status.
        /// </summary>
        private async Task<RestResponse> SendAsync(RestRequest request, CancellationToken cancellationToken)
        {
            var clientOptions = new RestClientOptions(_configuration.BasePath)
            {
                ClientCertificates = _configuration.ClientCertificates,
                Timeout = _configuration.Timeout,
                Proxy = _configuration.Proxy,
                UserAgent = _configuration.UserAgent,
                UseDefaultCredentials = _configuration.UseDefaultCredentials,
                RemoteCertificateValidationCallback = _configuration.RemoteCertificateValidationCallback,
            };

            using (var client = new RestClient(clientOptions))
            {
                var response = await client.ExecuteAsync(request, cancellationToken).ConfigureAwait(false);

                // Pure transport failures (DNS, TLS, connect) are rethrown, as
                // the generated client rethrows them.
                GeneratedResponses.ThrowIfNoResponse(response);
                return response;
            }
        }

        /// <summary>
        /// A response's headers and content headers, collected the way the
        /// generated <c>ApiClient</c> collects them for its responses and
        /// exceptions. Internal so that <see cref="FileTagTransport"/> collects
        /// them the same way.
        /// </summary>
        internal static Multimap<string, string> ResponseHeaders(RestResponse response)
        {
            var headers = new Multimap<string, string>();
            if (response.Headers != null)
            {
                foreach (var header in response.Headers)
                {
                    headers.Add(header.Name, ClientUtils.ParameterToString(header.Value));
                }
            }

            if (response.ContentHeaders != null)
            {
                foreach (var header in response.ContentHeaders)
                {
                    headers.Add(header.Name, ClientUtils.ParameterToString(header.Value));
                }
            }

            return headers;
        }

        /// <summary>
        /// The <see cref="ApiException"/> for an HTTP error response, as the
        /// generated exception factory builds it (<c>Configuration.DefaultExceptionFactory</c>):
        /// its status, the message <c>Error calling {operation}: {body}</c>,
        /// the body and the headers.
        /// </summary>
        internal static ApiException HttpError(
            int statusCode, string content, Multimap<string, string> headers, string operationName)
        {
            return new ApiException(statusCode, $"Error calling {operationName}: {content}", content, headers);
        }

        /// <summary>
        /// Maps an HTTP response to a result or an exception. Terminal
        /// <c>failed</c> results usually arrive as HTTP 500 whose body IS the
        /// result model (contract §2.4a): error responses whose body parses to
        /// a <c>failed</c> result throw <see cref="GeminaProcessingException"/>
        /// carrying it, except a final poll failure
        /// (<see cref="SubmitResponses.IsFinalPollFailure"/>: the lookup 404
        /// for a correlation that is missing or not the caller's, or the 403
        /// rejecting the API key or its source IP), which is no document's
        /// result; it and any other error body keep the plain
        /// <see cref="ApiException"/>, with the response's
        /// <paramref name="headers"/> (<c>Retry-After</c>, say). Internal +
        /// static so unit tests can exercise it offline with crafted bodies.
        /// </summary>
        internal static DocumentProcessingResultOutDTO HandleResponse(
            int statusCode, string content, Multimap<string, string> headers, string operationName)
        {
            if (statusCode >= 400)
            {
                if (SubmitResponses.IsFinalPollFailure(statusCode, content))
                {
                    throw HttpError(statusCode, content, headers, operationName);
                }

                var failedResult = TryParseFailedResult(content);
                if (failedResult != null)
                {
                    throw new GeminaProcessingException(failedResult);
                }

                throw HttpError(statusCode, content, headers, operationName);
            }

            if (string.IsNullOrEmpty(content))
            {
                throw new GeminaException(
                    $"Malformed server response: HTTP {statusCode} from {operationName} with an empty body.");
            }

            var result = JsonConvert.DeserializeObject<DocumentProcessingResultOutDTO>(content, SerializerSettings);
            if (result == null)
            {
                throw new GeminaException(
                    $"Malformed server response: could not parse the body returned by {operationName}.");
            }

            return result;
        }

        /// <summary>
        /// Attempts to parse an error-response body as a terminal
        /// <c>failed</c> <see cref="DocumentProcessingResultOutDTO"/>.
        /// Returns null for unparseable bodies, any non-<c>failed</c> status,
        /// or bodies without <c>meta</c> (the caller keeps the original
        /// transport error then). The <c>meta</c> requirement distinguishes a
        /// genuine document result from Gemina's generic error envelope —
        /// auth/quota errors also carry <c>status: "failed"</c> but
        /// <c>meta: null</c>, and must surface as transport errors (matching
        /// the other language SDKs, whose stricter deserializers reject the
        /// envelope outright). The API key's 403 rejection, whose <c>meta</c>
        /// is an object of nulls, is caught before this, by
        /// <see cref="SubmitResponses.IsFinalPollFailure"/>.
        /// </summary>
        internal static DocumentProcessingResultOutDTO TryParseFailedResult(string content)
        {
            if (string.IsNullOrEmpty(content))
            {
                return null;
            }

            try
            {
                var parsed = JsonConvert.DeserializeObject<DocumentProcessingResultOutDTO>(content, SerializerSettings);
                return parsed != null && parsed.Status == Model.ResponseStatus.Failed && parsed.Meta != null
                    ? parsed
                    : null;
            }
            catch (JsonException)
            {
                return null;
            }
        }

    }
}
