using System;
using System.Collections.Generic;
using System.IO;
using System.Threading.Tasks;
using Gemina.Sdk.Client;
using Gemina.Sdk.Model;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// Contract §4 #9: <see cref="GeminaClient.SubmitDocumentAsync"/> against the
    /// API's own bodies, on the wire, through both routes: the file submit
    /// (DocumentTransport) and the URL submit (the generated
    /// <c>CreateWebDocumentProcessingRequestWithHttpInfoAsync</c>).
    /// "New" tests cover behaviour SubmitDocumentAsync adds and fail without it
    /// (the method does not exist before 0.18.0). "Guard" tests pin what
    /// ProcessDocumentAsync's submit already did; they can only run once the
    /// method exists.
    /// </summary>
    public partial class MultipartWireTests
    {
        private static readonly Guid AcceptedCorrelationId = Guid.Parse("0b7c2a4e-58f1-4d0c-9a6e-2f4d8c1b3e57");
        private const string SubmitAttemptId = "6f1e9d2c-3b4a-4e5f-8a7b-9c0d1e2f3a4b";

        /// <summary>The API's accepted submit body (<c>build_document_processing_accepted_response</c>).</summary>
        private static readonly string AcceptedBody = JsonConvert.SerializeObject(new
        {
            status = "in_process",
            data = (object)null,
            errors = new object[0],
            meta = new { correlationId = AcceptedCorrelationId, externalId = SubmitAttemptId },
        });

        private static readonly object AcceptedMeta = new { correlationId = AcceptedCorrelationId };

        /// <summary>The API's failed envelope (<c>build_error_response</c>).</summary>
        private static string FailedEnvelope(string errorCode, string description, object meta)
        {
            return JsonConvert.SerializeObject(new
            {
                status = "failed",
                data = (object)null,
                meta,
                errors = new[] { new Dictionary<string, string> { ["error_code"] = errorCode, ["description"] = description } },
            });
        }

        /// <summary>
        /// One SubmitDocumentAsync against <paramref name="reply"/>: its result or the
        /// exception it threw, and every request the server received.
        /// </summary>
        private static async Task<(object Outcome, List<Captured> Requests)> SubmitAgainstAsync(
            Reply reply,
            bool url = false,
            List<UploadExtractionTypeEnum> types = null,
            ProcessDocumentOptions options = null)
        {
            object outcome = null;
            var replies = reply == null ? new Reply[0] : new[] { reply };
            var requests = await CaptureRequestsAsync(
                async baseUrl =>
                {
                    var source = url
                        ? GeminaDocumentSource.FromUrl(SampleUrl)
                        : GeminaDocumentSource.FromStream(new MemoryStream(PngBytes));
                    try
                    {
                        outcome = await new GeminaClient("probe-key", baseUrl)
                            .SubmitDocumentAsync(source, types ?? Types, options)
                            .ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        outcome = ex; // the test asserts on whatever was thrown
                    }
                },
                replies).ConfigureAwait(false);
            return (outcome, requests);
        }

        /// <summary>The malformed-response GeminaException with this response, not the processing error.</summary>
        private static GeminaException AssertMalformed(object outcome, int status, string body)
        {
            var error = Assert.IsType<GeminaException>(outcome);
            Assert.StartsWith("Malformed server response", error.Message);
            Assert.Equal(status, error.HttpStatus);
            Assert.Equal(body, error.ResponseBody);
            return error;
        }

        [Fact]
        public async Task SubmitDocument_New_AcceptedBodyIsReturnedAfterExactlyTheSubmitPost()
        {
            var (outcome, requests) = await SubmitAgainstAsync(new Reply(202, AcceptedBody));

            var result = Assert.IsType<DocumentProcessingResultOutDTO>(outcome);
            Assert.Equal(ResponseStatus.InProcess, result.Status);
            Assert.Equal(AcceptedCorrelationId, result.Meta.CorrelationId);
            var request = Assert.Single(requests);
            Assert.Equal(("POST", "/api/v1/documents/requests"), (request.Method, request.Path));
        }

        [Fact]
        public async Task SubmitDocument_New_SendsTheExactExternalIdTypesEndUserTemplateAndAllSettings()
        {
            var templateId = Guid.Parse("3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f");
            var (_, requests) = await SubmitAgainstAsync(
                new Reply(202, AcceptedBody),
                types: new List<UploadExtractionTypeEnum>
                {
                    UploadExtractionTypeEnum.CustomTemplate,
                    UploadExtractionTypeEnum.InvoiceHeaders,
                },
                options: new ProcessDocumentOptions
                {
                    ExternalId = SubmitAttemptId,
                    EndUserId = "end-user-7",
                    TemplateId = templateId,
                    ModelType = ModelType.Invictus,
                    Thinking = true,
                    Evaluation = false,
                    Correction = true,
                    IncludeCoordinates = false,
                });

            var request = WithFilePart(Assert.Single(requests));
            Assert.Equal(PngBytes, request.FileBytes);
            var parts = request.Parts;
            Assert.Equal(new[] { "custom_template", "invoice_headers" }, ValuesOf(parts, "extraction_types"));
            Assert.Equal(SubmitAttemptId, SingleValue(parts, "external_id"));
            Assert.Equal("end-user-7", SingleValue(parts, "end_user_id"));
            Assert.Equal("3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f", SingleValue(parts, "template_id"));
            Assert.Equal("invictus", SingleValue(parts, "model_type"));
            Assert.Equal("true", SingleValue(parts, "thinking"));
            Assert.Equal("false", SingleValue(parts, "evaluation"));
            Assert.Equal("true", SingleValue(parts, "correction"));
            Assert.Equal("false", SingleValue(parts, "include_coordinates"));
        }

        [Fact]
        public async Task SubmitDocument_New_UrlSourceGoesToTheWebRouteOnce()
        {
            var (outcome, requests) = await SubmitAgainstAsync(
                new Reply(202, AcceptedBody), url: true, options: new ProcessDocumentOptions { ExternalId = SubmitAttemptId });

            Assert.Equal(AcceptedCorrelationId, Assert.IsType<DocumentProcessingResultOutDTO>(outcome).Meta.CorrelationId);
            var request = Assert.Single(requests);
            Assert.Equal(("POST", "/api/v1/documents/requests/web"), (request.Method, request.Path));
            Assert.Equal(SubmitAttemptId, (string)JObject.Parse(request.Body)["externalId"]);
        }

        [Fact]
        public async Task SubmitDocument_New_EmptyTypeListIsRejectedBeforeAnyRequest()
        {
            var (outcome, requests) = await SubmitAgainstAsync(null, types: new List<UploadExtractionTypeEnum>());

            Assert.IsType<ArgumentException>(outcome);
            Assert.Empty(requests);
        }

        [Fact]
        public async Task SubmitDocument_New_NonTerminalWithoutCorrelationIdIsMalformed()
        {
            const string body = "{\"status\":\"in_process\",\"data\":null,\"meta\":{}}";
            AssertMalformed((await SubmitAgainstAsync(new Reply(202, body))).Outcome, 202, body);
        }

        [Fact]
        public async Task SubmitDocument_New_TerminalSuccessWithoutCorrelationIdIsReturned()
        {
            const string body = "{\"status\":\"success\",\"data\":null,\"meta\":{}}";
            var result = Assert.IsType<DocumentProcessingResultOutDTO>((await SubmitAgainstAsync(new Reply(200, body))).Outcome);
            Assert.Equal(ResponseStatus.Success, result.Status);
        }

        [Fact]
        public async Task SubmitDocument_New_UnknownStatusIsReturnedWithACorrelationIdAndMalformedWithout()
        {
            var withId = JsonConvert.SerializeObject(new { status = "queued_for_review", data = (object)null, meta = AcceptedMeta });
            const string withoutId = "{\"status\":\"queued_for_review\",\"data\":null,\"meta\":{}}";

            var result = Assert.IsType<DocumentProcessingResultOutDTO>((await SubmitAgainstAsync(new Reply(202, withId))).Outcome);
            Assert.Equal(ResponseStatus.UnknownDefaultOpenApi, result.Status);
            Assert.Equal(AcceptedCorrelationId, result.Meta.CorrelationId);
            AssertMalformed((await SubmitAgainstAsync(new Reply(202, withoutId))).Outcome, 202, withoutId);
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task SubmitDocument_New_200FailedRaisesTheProcessingErrorWithItsResponse(bool url)
        {
            var body = FailedEnvelope("PROCESSING_ERROR", "unreadable document", AcceptedMeta);
            var error = Assert.IsType<GeminaProcessingException>((await SubmitAgainstAsync(new Reply(200, body), url)).Outcome);

            Assert.Equal(200, error.HttpStatus);
            Assert.Equal(body, error.ResponseBody);
            Assert.Equal("PROCESSING_ERROR", Assert.Single(error.Result.Errors)["error_code"]);
            Assert.Null(error.InnerException);
        }

        [Fact]
        public async Task SubmitDocument_New_409And500WithTheSameCorrelationIdDifferByErrorCode()
        {
            var conflict = Assert.IsType<GeminaProcessingException>((await SubmitAgainstAsync(
                new Reply(409, FailedEnvelope("CONFLICT_ERROR", "This attempt was already submitted", AcceptedMeta)))).Outcome);
            var server = Assert.IsType<GeminaProcessingException>((await SubmitAgainstAsync(
                new Reply(500, FailedEnvelope("INTERNAL_ERROR", "Extraction engine unavailable", AcceptedMeta)))).Outcome);

            Assert.Equal("CONFLICT_ERROR", conflict.Result.Errors[0]["error_code"]);
            Assert.Equal("INTERNAL_ERROR", server.Result.Errors[0]["error_code"]);
            Assert.Equal("This attempt was already submitted", conflict.Result.Errors[0]["description"]);
            Assert.Equal("Extraction engine unavailable", server.Result.Errors[0]["description"]);
            Assert.Equal(AcceptedCorrelationId, conflict.Result.Meta.CorrelationId);
            Assert.Equal(AcceptedCorrelationId, server.Result.Meta.CorrelationId);
            Assert.Equal((409, 500), (conflict.HttpStatus.Value, server.HttpStatus.Value));
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task SubmitDocument_New_409WithDataAndMetaNullRaisesTheProcessingError(bool url)
        {
            // Regression: C# needed a non-null meta to map a failed body, so the
            // API's 409 envelope (a guided upload with the wrong types) stayed an ApiException.
            var body = FailedEnvelope("CONFLICT_ERROR", "extraction types do not match the guide", null);
            var reply = new Reply(409, body, new Dictionary<string, string> { ["X-Wire-Probe"] = "wire-409" });
            var error = Assert.IsType<GeminaProcessingException>((await SubmitAgainstAsync(reply, url)).Outcome);

            Assert.Equal(409, error.HttpStatus);
            Assert.Equal(body, error.ResponseBody);
            Assert.Equal(ResponseStatus.Failed, error.Result.Status);
            Assert.Null(error.Result.Data);
            Assert.Null(error.Result.Meta.CorrelationId);
            var entry = Assert.Single(error.Result.Errors);
            Assert.Equal("CONFLICT_ERROR", entry["error_code"]);
            Assert.Equal("extraction types do not match the guide", entry["description"]);

            // The HTTP error, as the generated client builds it, on both routes.
            var native = Assert.IsType<ApiException>(error.InnerException);
            Assert.Equal(409, native.ErrorCode);
            Assert.Equal(body, native.ErrorContent);
            Assert.True(native.Headers.ContainsKey("X-Wire-Probe"), "headers present: " + string.Join(", ", native.Headers.Keys));
            Assert.Contains("wire-409", native.Headers["X-Wire-Probe"]);
        }

        [Fact]
        public async Task SubmitDocument_New_FailedEnvelopeWithoutADataKeyHasATypedResult()
        {
            const string body = "{\"status\":\"failed\",\"meta\":{},\"errors\":[{\"description\":\"failed\"}]}";
            var error = Assert.IsType<GeminaProcessingException>((await SubmitAgainstAsync(new Reply(500, body))).Outcome);

            Assert.Null(error.Result.Data);
            Assert.Equal("failed", Assert.Single(error.Result.Errors)["description"]);
            Assert.Equal(body, error.ResponseBody);
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task SubmitDocument_New_NonUuidCorrelationIdIsMalformedNotASerializationError(bool url)
        {
            var body = FailedEnvelope("INTERNAL_ERROR", "boom", new { correlationId = "not-a-uuid" });
            var error = AssertMalformed((await SubmitAgainstAsync(new Reply(500, body), url)).Outcome, 500, body);
            Assert.IsAssignableFrom<JsonException>(error.InnerException);
        }

        [Fact]
        public async Task SubmitDocument_New_2xxResultTheModelRejectsIsMalformed()
        {
            const string body = "{\"status\":\"in_process\",\"data\":null,\"meta\":{\"correlationId\":\"not-a-uuid\"}}";
            var error = AssertMalformed((await SubmitAgainstAsync(new Reply(202, body))).Outcome, 202, body);
            Assert.IsAssignableFrom<JsonException>(error.InnerException);
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task SubmitDocument_Guard_FastApi422DetailKeepsTheApiException(bool url)
        {
            const string body = "{\"detail\":[{\"loc\":[\"body\",\"extraction_types\",0],\"msg\":\"bad\",\"type\":\"enum\"}]}";
            var error = Assert.IsType<ApiException>((await SubmitAgainstAsync(new Reply(422, body), url)).Outcome);
            Assert.Equal(422, error.ErrorCode);
            Assert.Equal(body, error.ErrorContent);
            // A content header: RestSharp keeps these apart from the ordinary
            // headers, so a transport that copied only those would drop it.
            Assert.True(error.Headers.ContainsKey("Content-Type"), "headers present: " + string.Join(", ", error.Headers.Keys));
            Assert.Contains("application/json", error.Headers["Content-Type"]);
        }

        [Theory]
        [InlineData("{\"status\":\"failed\",\"errors\":{}}")]
        [InlineData("{\"status\":\"failed\",\"errors\":[\"upstream unavailable\"]}")]
        public async Task SubmitDocument_New_500FailedWithoutAnErrorsListOfObjectsKeepsTheApiException(string body)
        {
            var error = Assert.IsType<ApiException>((await SubmitAgainstAsync(new Reply(500, body))).Outcome);
            Assert.Equal(500, error.ErrorCode);
            Assert.Equal(body, error.ErrorContent);
        }

        [Fact]
        public async Task SubmitDocument_New_200FailedWithStringErrorsIsMalformed()
        {
            const string body = "{\"status\":\"failed\",\"data\":null,\"meta\":{},\"errors\":[\"upstream unavailable\"]}";
            AssertMalformed((await SubmitAgainstAsync(new Reply(200, body))).Outcome, 200, body);
        }

        [Fact]
        public async Task SubmitDocument_New_2xxBodyThatIsNotAJsonObjectIsMalformed()
        {
            const string body = "<html>gateway</html>";
            AssertMalformed((await SubmitAgainstAsync(new Reply(200, body))).Outcome, 200, body);
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task SubmitDocument_New_307WithoutLocationRaisesTheApiException(bool url)
        {
            // Regression: C#'s submit paths treat only >= 400 as an error, so a
            // 3xx reached result handling.
            const string body = "<p>moved, no Location</p>";
            var error = Assert.IsType<ApiException>((await SubmitAgainstAsync(new Reply(307, body), url)).Outcome);
            Assert.Equal(307, error.ErrorCode);
            Assert.Equal(body, error.ErrorContent);
        }

        [Fact]
        public async Task SubmitDocument_New_FailureWithoutADescriptionExposesItsStatusAndExactBody()
        {
            // Spacing and key order as sent, so only the raw text can match.
            const string body500 = "{ \"status\": \"failed\", \"errors\": [ { \"error_code\": \"INTERNAL_ERROR\" } ], \"meta\": null }";
            const string body200 = "{\"errors\":[{}],\"status\":\"failed\",\"data\":null}";
            var on500 = Assert.IsType<GeminaProcessingException>((await SubmitAgainstAsync(new Reply(500, body500))).Outcome);
            var on200 = Assert.IsType<GeminaProcessingException>((await SubmitAgainstAsync(new Reply(200, body200))).Outcome);

            Assert.Equal((500, body500), (on500.HttpStatus.Value, on500.ResponseBody));
            Assert.Equal((200, body200), (on200.HttpStatus.Value, on200.ResponseBody));
        }
    }
}
