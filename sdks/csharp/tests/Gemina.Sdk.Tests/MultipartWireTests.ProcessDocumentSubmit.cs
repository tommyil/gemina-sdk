using System;
using System.IO;
using System.Threading.Tasks;
using Gemina.Sdk.Client;
using Newtonsoft.Json;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// <see cref="GeminaClient.ProcessDocumentAsync(GeminaDocumentSource, System.Collections.Generic.List{Gemina.Sdk.Model.UploadExtractionTypeEnum}, ProcessDocumentOptions, System.Threading.CancellationToken)"/>
    /// reads a failed submit with SubmitDocumentAsync's classifier (0.19.0),
    /// on both routes. "New" tests failed on 0.18.0, which raised the
    /// ApiException for an envelope with <c>meta: null</c>.
    /// </summary>
    public partial class MultipartWireTests
    {
        private static async Task<object> ProcessAgainstAsync(Reply reply, bool url)
        {
            object outcome = null;
            await CaptureRequestsAsync(
                async baseUrl =>
                {
                    var source = url
                        ? GeminaDocumentSource.FromUrl(SampleUrl)
                        : GeminaDocumentSource.FromStream(new MemoryStream(PngBytes));
                    try
                    {
                        outcome = await new GeminaClient("probe-key", baseUrl)
                            .ProcessDocumentAsync(source, Types)
                            .ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        outcome = ex; // the test asserts on whatever was thrown
                    }
                },
                reply).ConfigureAwait(false);
            return outcome;
        }

        [Theory]
        [InlineData(false, 409, "CONFLICT_ERROR")]
        [InlineData(true, 409, "CONFLICT_ERROR")]
        [InlineData(false, 401, "AUTHENTICATION_ERROR")]
        [InlineData(true, 429, "RATE_LIMIT_ERROR")]
        public async Task ProcessDocument_New_AFailedEnvelopeWithNullMetaRaisesTheProcessingError(
            bool url, int status, string errorCode)
        {
            var body = FailedEnvelope(errorCode, "rejected", null);

            var outcome = await ProcessAgainstAsync(new Reply(status, body), url);

            var error = Assert.IsType<GeminaProcessingException>(outcome);
            Assert.Equal(status, error.HttpStatus);
            Assert.Equal(body, error.ResponseBody);
            Assert.Null(error.Result.Meta.CorrelationId);
            Assert.Equal(errorCode, Assert.Single(error.Result.Errors)["error_code"]);
            var inner = Assert.IsType<ApiException>(error.InnerException);
            Assert.Equal(status, inner.ErrorCode);
            Assert.Equal(body, inner.ErrorContent);
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task ProcessDocument_New_AFailedEnvelopeWithMetaCarriesTheResponse(bool url)
        {
            var body = FailedEnvelope("CONFLICT_ERROR", "already submitted", AcceptedMeta);

            var outcome = await ProcessAgainstAsync(new Reply(409, body), url);

            var error = Assert.IsType<GeminaProcessingException>(outcome);
            Assert.Equal(AcceptedCorrelationId, error.Result.Meta.CorrelationId);
            Assert.Equal(409, error.HttpStatus);
            Assert.Equal(body, error.ResponseBody);
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task ProcessDocument_Guard_ANonEnvelopeErrorKeepsTheApiException(bool url)
        {
            var outcome = await ProcessAgainstAsync(new Reply(503, "{\"detail\":\"upstream\"}"), url);

            var error = Assert.IsType<ApiException>(outcome);
            Assert.Equal(503, error.ErrorCode);
            Assert.Equal("{\"detail\":\"upstream\"}", error.ErrorContent);
        }

        /// <summary>A terminal result the helpers would return as it is.</summary>
        private static readonly string SuccessBody = JsonConvert.SerializeObject(new
        {
            status = "success",
            data = (object)null,
            errors = new object[0],
            meta = new { correlationId = AcceptedCorrelationId },
        });

        [Theory]
        [InlineData(false, true)]
        [InlineData(true, true)]
        [InlineData(false, false)]
        [InlineData(true, false)]
        public async Task ProcessDocument_New_307WithoutLocationRaisesTheApiExceptionNeverAResult(bool url, bool resultShaped)
        {
            // Regression: the file submit treated only >= 400 as an error and the
            // typed URL submit returned what it could read, so a 307 without
            // Location completed the helper (or failed as malformed when empty).
            var body = resultShaped ? SuccessBody : "";

            var outcome = await ProcessAgainstAsync(new Reply(307, body), url);

            var error = Assert.IsType<ApiException>(outcome);
            Assert.Equal(307, error.ErrorCode);
            if (resultShaped)
            {
                Assert.Equal(body, error.ErrorContent);
            }
        }

        [Fact]
        public async Task ProcessDocument_New_AnUndecodable2xxUrlSubmitIsTheMalformedResponseError()
        {
            // 0.18.0 raised GeminaException for this; 0.19.0's typed-call check
            // made it an ApiException until the submit read it as
            // SubmitDocumentAsync does.
            var outcome = await ProcessAgainstAsync(new Reply(200, HtmlBody), url: true);

            AssertMalformed(outcome, 200, HtmlBody);
        }

        public static readonly TheoryData<bool, string> UnreadableEnvelopes = new TheoryData<bool, string>
        {
            { false, "{\"status\":\"failed\",\"errors\":[{}],\"meta\":null,\"data\":{\"extractions\":1}}" },
            { true, "{\"status\":\"failed\",\"errors\":[{}],\"meta\":null,\"data\":{\"extractions\":1}}" },
            { false, "{\"status\":\"failed\",\"errors\":[{}],\"meta\":null,\"servedAt\":\"not-a-date\"}" },
            { true, "{\"status\":\"failed\",\"errors\":[{}],\"meta\":null,\"servedAt\":\"not-a-date\"}" },
        };

        [Theory]
        [MemberData(nameof(UnreadableEnvelopes))]
        public async Task Submits_Guard_AFailedEnvelopeTheModelCantReadIsMalformedOnBothHelpers(bool url, string body)
        {
            var processed = AssertMalformed(await ProcessAgainstAsync(new Reply(409, body), url), 409, body);
            var submitted = AssertMalformed((await SubmitAgainstAsync(new Reply(409, body), url)).Outcome, 409, body);

            Assert.IsAssignableFrom<JsonException>(processed.InnerException);
            Assert.IsAssignableFrom<JsonException>(submitted.InnerException);
        }

        public static readonly TheoryData<bool, string> Unreadable2xxBodies = new TheoryData<bool, string>
        {
            { false, "<html>gateway</html>" },
            { true, "<html>gateway</html>" },
            { false, "{\"status\":\"in_process\",\"errors\":[],\"meta\":{\"correlationId\":\"" + AcceptedCorrelationId + "\"},\"data\":{\"extractions\":1}}" },
            { true, "{\"status\":\"in_process\",\"errors\":[],\"meta\":{\"correlationId\":\"" + AcceptedCorrelationId + "\"},\"data\":{\"extractions\":1}}" },
        };

        [Theory]
        [MemberData(nameof(Unreadable2xxBodies))]
        public async Task ProcessDocument_New_A2xxSubmitTheModelCantReadIsMalformedOnBothRoutes(bool url, string body)
        {
            // Regression: the file submit decoded with JsonConvert and let its
            // JsonException out; the URL route already raised the malformed error.
            AssertMalformed(await ProcessAgainstAsync(new Reply(202, body), url), 202, body);
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task ProcessDocument_New_A200FailedWithoutAnErrorsListOfObjectsIsMalformed(bool url)
        {
            // The submit reads a 2xx as SubmitDocumentAsync does (contract §2 rules 1-4).
            const string body = "{\"status\":\"failed\",\"data\":null,\"meta\":{},\"errors\":[\"upstream unavailable\"]}";

            AssertMalformed(await ProcessAgainstAsync(new Reply(200, body), url), 200, body);
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task ProcessDocument_New_A200FailedEnvelopeCarriesTheResponse(bool url)
        {
            // Regression: the processing exception from a 2xx submit had no
            // HttpStatus or ResponseBody (SubmitDocumentAsync's has both).
            var body = FailedEnvelope("PROCESSING_ERROR", "unreadable document", AcceptedMeta);

            var error = Assert.IsType<GeminaProcessingException>(await ProcessAgainstAsync(new Reply(200, body), url));

            Assert.Equal(200, error.HttpStatus);
            Assert.Equal(body, error.ResponseBody);
            Assert.Equal(AcceptedCorrelationId, error.Result.Meta.CorrelationId);
        }
    }
}
