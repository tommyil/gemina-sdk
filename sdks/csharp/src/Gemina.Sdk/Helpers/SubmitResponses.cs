using System;
using System.IO;
using System.Linq;
using Gemina.Sdk.Client;
using Gemina.Sdk.Model;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Gemina.Sdk
{
    /// <summary>One submit response as received: its status, body and headers.</summary>
    internal sealed class SubmitResponse
    {
        internal SubmitResponse(int statusCode, string content, Multimap<string, string> headers)
        {
            StatusCode = statusCode;
            Content = content;
            Headers = headers;
        }

        internal int StatusCode { get; }

        internal string Content { get; }

        internal Multimap<string, string> Headers { get; }
    }

    /// <summary>
    /// <see cref="GeminaClient.SubmitDocumentAsync"/>'s rule for a submit
    /// response (contract §2), read from the body as received, before any
    /// model reads it.
    /// </summary>
    internal static class SubmitResponses
    {
        /// <summary>
        /// The accepted result of <paramref name="response"/>, or the error it
        /// stands for: any status outside 200–299 is an
        /// <see cref="ApiException"/> as the generated exception factory builds
        /// it, with the response's headers. The API's failed envelope throws
        /// <see cref="GeminaProcessingException"/>, whose
        /// <c>InnerException</c> is that <see cref="ApiException"/> for a
        /// non-2xx; any other non-2xx throws the <see cref="ApiException"/>
        /// itself; a 2xx body that is not a JSON object, says <c>failed</c>, or
        /// can't be read as a result throws the malformed-response
        /// <see cref="GeminaException"/>. Then <see cref="Accept(DocumentProcessingResultOutDTO, SubmitResponse)"/>.
        /// </summary>
        internal static DocumentProcessingResultOutDTO Accept(SubmitResponse response, string operationName)
        {
            ThrowIfFailed(response, operationName);

            var failure = FailedEnvelopeException(response.StatusCode, response.Content, null);
            if (failure != null)
            {
                throw failure;
            }

            var body = ParseObject(response.Content);
            if (body == null)
            {
                throw Malformed("the submit response body is not a JSON object", response.StatusCode, response.Content, null);
            }

            if (IsFailed(body))
            {
                throw Malformed(
                    "a failed submit response without an errors list of objects", response.StatusCode, response.Content, null);
            }

            return Accept(ReadResult(response), response);
        }

        /// <summary>
        /// A 2xx submit body read as a result, or the malformed-response
        /// <see cref="GeminaException"/> with the status and body as received:
        /// for a body that is not JSON, that the result model rejects, or that
        /// reads as no result (empty, <c>null</c>). Shared by
        /// <see cref="Accept(SubmitResponse, string)"/> and
        /// <c>ProcessDocumentAsync</c>'s file submit.
        /// </summary>
        internal static DocumentProcessingResultOutDTO ReadResult(SubmitResponse response)
        {
            DocumentProcessingResultOutDTO result;
            try
            {
                result = JsonConvert.DeserializeObject<DocumentProcessingResultOutDTO>(
                    response.Content ?? string.Empty, DocumentTransport.SerializerSettings);
            }
            catch (JsonException ex)
            {
                throw Malformed("the result model can't read the submit response", response.StatusCode, response.Content, ex);
            }

            if (result == null)
            {
                throw Malformed("the submit response carried no result", response);
            }

            return result;
        }

        /// <summary>
        /// The error a submit response outside 200–299 stands for (contract §2
        /// rule 1): <see cref="GeminaProcessingException"/> for the API's failed
        /// envelope, with the <see cref="ApiException"/> as its
        /// <c>InnerException</c>; otherwise that <see cref="ApiException"/>,
        /// as the generated exception factory builds it, with the response's
        /// headers. Returns for a 2xx. The generated factory only acts from 400
        /// up, so a 3xx (a 307 without Location) would otherwise read as a
        /// result. Shared by both submits' file route and
        /// <see cref="GeminaClient.SubmitDocumentAsync"/>'s URL route.
        /// </summary>
        internal static void ThrowIfFailed(SubmitResponse response, string operationName)
        {
            if (response.StatusCode >= 200 && response.StatusCode <= 299)
            {
                return;
            }

            var httpError = DocumentTransport.HttpError(response.StatusCode, response.Content, response.Headers, operationName);
            throw (Exception)FailedEnvelopeException(response.StatusCode, response.Content, httpError) ?? httpError;
        }

        /// <summary>
        /// The submit rule for a typed result: <c>success</c>, <c>partial</c>
        /// and <c>empty</c> are returned; any other status needs
        /// <c>Meta.CorrelationId</c>. <paramref name="response"/> is null when an
        /// injected <see cref="Api.IDocumentApi"/> returned only a result; a
        /// <c>failed</c> result then throws
        /// <see cref="GeminaProcessingException"/> without response details.
        /// </summary>
        internal static DocumentProcessingResultOutDTO Accept(DocumentProcessingResultOutDTO result, SubmitResponse response)
        {
            if (result == null)
            {
                throw Malformed("the submit response carried no result", response);
            }

            switch (result.Status)
            {
                case ResponseStatus.Failed:
                    throw new GeminaProcessingException(result);
                case ResponseStatus.Success:
                case ResponseStatus.Partial:
                case ResponseStatus.Empty:
                    return result;
            }

            if (result.Meta?.CorrelationId == null)
            {
                throw Malformed(
                    $"a submit response with status \"{result.Status}\" has no meta.correlationId", response);
            }

            return result;
        }

        /// <summary>
        /// The error for the API's failed envelope (<c>api_exception_handlers.py</c>):
        /// a JSON object with <c>status: "failed"</c> and an <c>errors</c> list of
        /// JSON objects, sent with any HTTP status and with <c>meta</c> null or
        /// not. Its result is read from a copy in which a missing <c>data</c> is
        /// null and a missing or null <c>meta</c> is <c>{}</c>; the error keeps
        /// the body as received. A copy the result model still rejects gives
        /// the malformed-response <see cref="GeminaException"/> instead. Null
        /// for any other body.
        /// </summary>
        /// <param name="statusCode">The response's HTTP status.</param>
        /// <param name="content">The response's body, as received.</param>
        /// <param name="innerException">The <c>ApiException</c> for a non-2xx, or null.</param>
        internal static GeminaException FailedEnvelopeException(
            int statusCode, string content, Exception innerException)
        {
            var envelope = ParseObject(content);
            if (envelope == null
                || !IsFailed(envelope)
                || !(envelope["errors"] is JArray errors)
                || !errors.All(item => item.Type == JTokenType.Object))
            {
                return null;
            }

            var readable = (JObject)envelope.DeepClone();
            if (readable.Property("data") == null)
            {
                readable["data"] = JValue.CreateNull();
            }

            if (readable["meta"] == null || readable["meta"].Type == JTokenType.Null)
            {
                readable["meta"] = new JObject();
            }

            DocumentProcessingResultOutDTO result;
            try
            {
                result = JsonConvert.DeserializeObject<DocumentProcessingResultOutDTO>(
                    readable.ToString(Formatting.None), DocumentTransport.SerializerSettings);
            }
            catch (JsonException ex)
            {
                return Malformed("the result model can't read the failed submit response", statusCode, content, ex);
            }

            return new GeminaProcessingException(result, statusCode, content, innerException);
        }

        private static bool IsFailed(JObject body)
        {
            var status = body["status"];
            return status != null && status.Type == JTokenType.String && (string)status == "failed";
        }

        /// <summary>The body as a JSON object, or null when it is not JSON or not an object.</summary>
        internal static JObject ParseObject(string content)
        {
            if (string.IsNullOrEmpty(content))
            {
                return null;
            }

            // Strings stay strings: the copy is written back out and read by
            // the result model, which parses its own dates.
            using (var reader = new JsonTextReader(new StringReader(content)) { DateParseHandling = DateParseHandling.None })
            {
                try
                {
                    return JToken.ReadFrom(reader) as JObject;
                }
                catch (JsonReaderException)
                {
                    return null;
                }
            }
        }

        /// <summary>The malformed-response error; message only when <paramref name="response"/> is null.</summary>
        internal static GeminaException Malformed(string reason, SubmitResponse response)
        {
            return response == null
                ? new GeminaException("Malformed server response: " + reason)
                : Malformed(reason, response.StatusCode, response.Content, null);
        }

        /// <summary>The malformed-response error, with the response's status and body as received.</summary>
        internal static GeminaException Malformed(
            string reason, int statusCode, string content, Exception innerException)
        {
            return new GeminaException("Malformed server response: " + reason, statusCode, content, innerException);
        }
    }
}
