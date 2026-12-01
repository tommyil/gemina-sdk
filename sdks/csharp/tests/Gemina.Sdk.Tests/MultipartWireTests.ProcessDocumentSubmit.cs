using System;
using System.IO;
using System.Threading.Tasks;
using Gemina.Sdk.Client;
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
    }
}
