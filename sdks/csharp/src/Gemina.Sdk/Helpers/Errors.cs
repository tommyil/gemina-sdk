using System;
using Gemina.Sdk.Model;

namespace Gemina.Sdk
{
    /// <summary>
    /// Base exception for errors raised by the hand-written Gemina helper
    /// layer. Transport/HTTP errors from the generated client
    /// (<see cref="Gemina.Sdk.Client.ApiException"/>) pass through unwrapped.
    /// </summary>
    public class GeminaException : Exception
    {
        /// <summary>Initializes a new instance of the <see cref="GeminaException"/> class.</summary>
        public GeminaException()
        {
        }

        /// <summary>Initializes a new instance with a message.</summary>
        /// <param name="message">The error message.</param>
        public GeminaException(string message)
            : base(message)
        {
        }

        /// <summary>Initializes a new instance with a message and inner exception.</summary>
        /// <param name="message">The error message.</param>
        /// <param name="innerException">The underlying cause.</param>
        public GeminaException(string message, Exception innerException)
            : base(message, innerException)
        {
        }

        /// <summary>Initializes a new instance raised for an HTTP response the helper read.</summary>
        /// <param name="message">The error message.</param>
        /// <param name="httpStatus">The response's HTTP status.</param>
        /// <param name="responseBody">The response's body, exactly as received.</param>
        /// <param name="innerException">The underlying cause, or null.</param>
        public GeminaException(string message, int httpStatus, string responseBody, Exception innerException)
            : base(message, innerException)
        {
            HttpStatus = httpStatus;
            ResponseBody = responseBody;
        }

        /// <summary>
        /// The HTTP status of the response this exception was raised for, when
        /// the helper read one (<see cref="GeminaClient.SubmitDocumentAsync"/>'s
        /// processing and malformed-response errors, and the processing error
        /// for a failed submit in <c>ProcessDocumentAsync</c>); null otherwise.
        /// </summary>
        public int? HttpStatus { get; }

        /// <summary>
        /// That response's body, exactly as received; null when
        /// <see cref="HttpStatus"/> is.
        /// </summary>
        public string ResponseBody { get; }
    }

    /// <summary>
    /// Thrown when document processing reaches the terminal <c>failed</c>
    /// status. The full result is available via <see cref="Result"/>: its
    /// <c>Errors</c> list carries the failure details (each entry's
    /// <c>error_code</c> and <c>description</c>), and <c>Meta.CorrelationId</c>
    /// the request's id when the API sent one.
    /// </summary>
    public class GeminaProcessingException : GeminaException
    {
        /// <summary>The terminal <c>failed</c> processing result.</summary>
        public DocumentProcessingResultOutDTO Result { get; }

        /// <summary>Initializes a new instance carrying the failed result.</summary>
        /// <param name="result">The terminal <c>failed</c> result returned by the API.</param>
        public GeminaProcessingException(DocumentProcessingResultOutDTO result)
            : base(BuildMessage(result))
        {
            Result = result;
        }

        /// <summary>Initializes a new instance carrying the failed result and the response it was read from.</summary>
        /// <param name="result">The terminal <c>failed</c> result returned by the API.</param>
        /// <param name="httpStatus">The response's HTTP status.</param>
        /// <param name="responseBody">The response's body, exactly as received.</param>
        /// <param name="innerException">The underlying cause (the generated <c>ApiException</c> for a non-2xx), or null.</param>
        public GeminaProcessingException(
            DocumentProcessingResultOutDTO result, int httpStatus, string responseBody, Exception innerException)
            : base(BuildMessage(result), httpStatus, responseBody, innerException)
        {
            Result = result;
        }

        private static string BuildMessage(DocumentProcessingResultOutDTO result)
        {
            var errorCount = result?.Errors?.Count ?? 0;
            return errorCount > 0
                ? $"Document processing failed with {errorCount} error(s); inspect the Result.Errors list for details."
                : "Document processing failed; inspect the Result property for details.";
        }
    }

    /// <summary>
    /// Thrown when the overall polling deadline is exceeded before document
    /// processing reaches a terminal status. Carries the
    /// <see cref="CorrelationId"/> and the last result seen, so callers may
    /// resume polling themselves (e.g. via
    /// <c>Documents.GetDocumentProcessingResultByCorrelationIdAsync</c>).
    /// </summary>
    public class GeminaTimeoutException : GeminaException
    {
        /// <summary>Correlation id of the in-flight processing request.</summary>
        public Guid CorrelationId { get; }

        /// <summary>The last (non-terminal) result seen before the deadline, if any.</summary>
        public DocumentProcessingResultOutDTO LastResult { get; }

        /// <summary>Initializes a new instance carrying the correlation id and last seen result.</summary>
        /// <param name="correlationId">Correlation id of the in-flight request.</param>
        /// <param name="lastResult">The last result seen before timing out (may be null).</param>
        /// <param name="timeoutSeconds">The deadline that was exceeded, in seconds.</param>
        public GeminaTimeoutException(Guid correlationId, DocumentProcessingResultOutDTO lastResult, double timeoutSeconds)
            : base($"Document processing did not reach a terminal status within {timeoutSeconds}s " +
                   $"(correlationId: {correlationId}). You can resume polling with " +
                   "Documents.GetDocumentProcessingResultByCorrelationIdAsync.")
        {
            CorrelationId = correlationId;
            LastResult = lastResult;
        }
    }

    /// <summary>
    /// Thrown by <see cref="GeminaClient.WaitForIndexingReadyAsync"/> when a
    /// document's search scope (its <see cref="ExternalId"/> and
    /// <see cref="EndUserId"/>) will not become, or did not become, ready to
    /// search. <see cref="Reason"/> says which, one of the
    /// <see cref="GeminaIndexingReason"/> constants.
    /// </summary>
    public class GeminaIndexingException : GeminaException
    {
        /// <summary>
        /// Why the wait stopped: <c>unavailable</c>, <c>no_state</c>,
        /// <c>unknown_state</c> or <c>timeout</c>, the constants of
        /// <see cref="GeminaIndexingReason"/>.
        /// </summary>
        public string Reason { get; }

        /// <summary>The external id the wait was for.</summary>
        public string ExternalId { get; }

        /// <summary>The end-user id the wait was for; null when a session token pinned to an end user supplied it.</summary>
        public string EndUserId { get; }

        /// <summary>
        /// The query metadata the exception was thrown for; for
        /// <c>timeout</c>, the last one read, or null when no query succeeded.
        /// </summary>
        public QueryMetaDTO LastMeta { get; }

        /// <summary>Initializes a new instance with a reason, a message, the scope and the last metadata.</summary>
        /// <param name="reason">One of the <see cref="GeminaIndexingReason"/> constants.</param>
        /// <param name="message">The error message.</param>
        /// <param name="externalId">The external id the wait was for.</param>
        /// <param name="endUserId">The end-user id the wait was for, or null.</param>
        /// <param name="lastMeta">The query metadata the exception was thrown for, or null.</param>
        public GeminaIndexingException(
            string reason, string message, string externalId, string endUserId, QueryMetaDTO lastMeta)
            : base(message)
        {
            Reason = reason;
            ExternalId = externalId;
            EndUserId = endUserId;
            LastMeta = lastMeta;
        }
    }

    /// <summary>
    /// The values of <see cref="GeminaIndexingException.Reason"/> (contract §2b).
    /// </summary>
    public static class GeminaIndexingReason
    {
        /// <summary>The scope will not become searchable: a failed extraction, no indexable content, or indexing skipped.</summary>
        public const string Unavailable = "unavailable";

        /// <summary>The query reported no indexing state: it had no end-user id, from the call or a pinned session token.</summary>
        public const string NoState = "no_state";

        /// <summary>The query reported an indexing state this SDK does not know.</summary>
        public const string UnknownState = "unknown_state";

        /// <summary>The scope was still preparing when the deadline passed.</summary>
        public const string Timeout = "timeout";
    }

    /// <summary>
    /// Thrown by <see cref="GeminaWebhooks.Unwrap(string, System.Collections.Generic.IEnumerable{System.Collections.Generic.KeyValuePair{string, string}}, string, WebhookOptions)"/>
    /// when an incoming webhook cannot be verified or parsed (contract §6).
    /// No other exception type leaves the helper.
    /// </summary>
    public class GeminaWebhookVerificationException : GeminaException
    {
        /// <summary>
        /// Why the delivery was refused: <c>missing_header</c>, <c>ambiguous_header</c>,
        /// <c>invalid_timestamp</c>, <c>timestamp_out_of_tolerance</c>, <c>invalid_secret</c>,
        /// <c>no_matching_signature</c> or <c>invalid_body</c>, the constants of
        /// <see cref="GeminaWebhookVerificationReason"/>.
        /// </summary>
        public string Reason { get; }

        /// <summary>Initializes a new instance with a reason and a message.</summary>
        /// <param name="reason">One of the reason names listed on <see cref="Reason"/>.</param>
        /// <param name="message">The error message.</param>
        public GeminaWebhookVerificationException(string reason, string message)
            : base(message)
        {
            Reason = reason;
        }

        /// <summary>Initializes a new instance with a reason, a message and the underlying cause.</summary>
        /// <param name="reason">One of the reason names listed on <see cref="Reason"/>.</param>
        /// <param name="message">The error message.</param>
        /// <param name="innerException">The underlying cause.</param>
        public GeminaWebhookVerificationException(string reason, string message, Exception innerException)
            : base(message, innerException)
        {
            Reason = reason;
        }
    }

    /// <summary>
    /// The values of <see cref="GeminaWebhookVerificationException.Reason"/> (contract §6).
    /// </summary>
    public static class GeminaWebhookVerificationReason
    {
        /// <summary>A <c>webhook-id</c>, <c>webhook-timestamp</c> or <c>webhook-signature</c> header is missing.</summary>
        public const string MissingHeader = "missing_header";

        /// <summary>A <c>webhook-id</c>, <c>webhook-timestamp</c> or <c>webhook-signature</c> header was sent more than once with different values.</summary>
        public const string AmbiguousHeader = "ambiguous_header";

        /// <summary>The <c>webhook-timestamp</c> header is not 1 to 12 ASCII digits.</summary>
        public const string InvalidTimestamp = "invalid_timestamp";

        /// <summary>The timestamp is too far from the clock, or the clock or the tolerance is not usable.</summary>
        public const string TimestampOutOfTolerance = "timestamp_out_of_tolerance";

        /// <summary>The signing secret is not <c>whsec_</c> followed by base64 of at least one byte.</summary>
        public const string InvalidSecret = "invalid_secret";

        /// <summary>No <c>v1</c> signature in the <c>webhook-signature</c> header matches the body.</summary>
        public const string NoMatchingSignature = "no_matching_signature";

        /// <summary>The body is not one JSON object, or a known event's data is incomplete or cannot be read.</summary>
        public const string InvalidBody = "invalid_body";
    }
}
