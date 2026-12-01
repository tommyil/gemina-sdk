using System;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Gemina.Sdk.Api;
using Gemina.Sdk.Client;
using Gemina.Sdk.Model;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// A typed generated call never returns null for its DTO (0.19.0). An
    /// undecodable 2xx body throws <see cref="ApiException"/> with the
    /// response, while <c>WithHttpInfo</c> still hands the response back; a
    /// request that got no response throws its own exception from both.
    /// Every test here failed on 0.18.0, where each case returned null,
    /// except the two guards (204 and <c>WithHttpInfo</c>'s raw access).
    /// </summary>
    public partial class MultipartWireTests
    {
        private const string HtmlBody = "<html>upstream error</html>";

        private static DocumentApi DocumentsAt(string baseUrl)
        {
            return new DocumentApi(new Configuration { BasePath = baseUrl });
        }

        /// <summary>A base URL on a loopback port nothing listens on.</summary>
        private static string RefusingBaseUrl()
        {
            return $"http://127.0.0.1:{JsonResponseServer.GetFreePort()}";
        }

        [Theory]
        [InlineData(HtmlBody)]
        [InlineData("")]
        public async Task GeneratedCall_New_AnUndecodable200ThrowsApiExceptionWithTheResponse(string body)
        {
            ApiException error = null;
            await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => DocumentsAt(baseUrl).GetDocumentProcessingResultByCorrelationIdAsync(AcceptedCorrelationId)),
                new Reply(200, body, new System.Collections.Generic.Dictionary<string, string> { ["Retry-After"] = "30" }));

            Assert.Equal(200, error.ErrorCode);
            Assert.Equal(body, error.ErrorContent);
            Assert.Equal(new[] { "30" }, error.Headers["Retry-After"]);
            Assert.StartsWith("Error calling GetDocumentProcessingResultByCorrelationId: ", error.Message);
        }

        [Fact]
        public async Task GeneratedCall_New_TheSyncCallThrowsTooAndNamesTheDecodeError()
        {
            ApiException error = null;
            await CaptureRequestsAsync(
                baseUrl =>
                {
                    error = Assert.Throws<ApiException>(
                        () => DocumentsAt(baseUrl).GetDocumentProcessingResultByCorrelationId(AcceptedCorrelationId));
                    return Task.CompletedTask;
                },
                new Reply(200, HtmlBody));

            Assert.Equal(200, error.ErrorCode);
            Assert.Equal(HtmlBody, error.ErrorContent);
            Assert.Contains("Unexpected character", error.Message); // RestSharp's decode error, from ErrorText
        }

        [Fact]
        public async Task GeneratedCall_Guard_WithHttpInfoStillReturnsTheUndecodableResponse()
        {
            ApiResponse<DocumentProcessingResultOutDTO> response = null;
            await CaptureRequestsAsync(
                async baseUrl => response = await DocumentsAt(baseUrl)
                    .GetDocumentProcessingResultByCorrelationIdWithHttpInfoAsync(AcceptedCorrelationId),
                new Reply(200, HtmlBody));

            Assert.Equal(200, (int)response.StatusCode);
            Assert.Null(response.Data);
            Assert.Equal(HtmlBody, response.RawContent);
        }

        private static SubscriptionsApi SubscriptionsAt(string baseUrl)
        {
            return new SubscriptionsApi(new Configuration { BasePath = baseUrl });
        }

        private static SubscribeInDTO PlanChange()
        {
            return new SubscribeInDTO(planId: Guid.NewGuid());
        }

        [Fact]
        public async Task GeneratedCall_New_AnUndecodable200ForAUnionResultThrowsApiExceptionWithTheResponse()
        {
            // Regression: the union's FromJson threw InvalidDataException before
            // the response was built, so the status, body and headers were lost.
            ApiException error = null;
            await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => SubscriptionsAt(baseUrl).ChangePlanAsync(PlanChange())),
                new Reply(200, HtmlBody, new System.Collections.Generic.Dictionary<string, string> { ["Retry-After"] = "30" }));

            Assert.Equal(200, error.ErrorCode);
            Assert.Equal(HtmlBody, error.ErrorContent);
            Assert.Equal(new[] { "30" }, error.Headers["Retry-After"]);
            Assert.StartsWith("Error calling ChangePlan: ", error.Message);
            Assert.Contains("cannot be deserialized into any schema", error.Message); // the union's decode error, from ErrorText
        }

        [Fact]
        public async Task GeneratedCall_New_WithHttpInfoReturnsAnUndecodableUnionResponse()
        {
            ApiResponse<ResponseChangePlan> response = null;
            await CaptureRequestsAsync(
                async baseUrl => response = await SubscriptionsAt(baseUrl).ChangePlanWithHttpInfoAsync(PlanChange()),
                new Reply(200, HtmlBody));

            Assert.Equal(200, (int)response.StatusCode);
            Assert.Null(response.Data);
            Assert.Equal(HtmlBody, response.RawContent);
            Assert.Contains("cannot be deserialized into any schema", response.ErrorText);
        }

        [Fact]
        public async Task GeneratedCall_New_AnHtmlErrorForAUnionResultIsTheHttpError()
        {
            ApiException error = null;
            await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => SubscriptionsAt(baseUrl).ChangePlanAsync(PlanChange())),
                new Reply(502, HtmlBody));

            Assert.Equal(502, error.ErrorCode);
            Assert.Equal(HtmlBody, error.ErrorContent);
        }

        [Fact]
        public async Task GeneratedCall_New_A3xxWithAReadableBodyThrowsApiExceptionNotTheResult()
        {
            // The exception factory acts from 400 up; a 307 without Location is
            // not followed, and its body is never the operation's result.
            var body = "{\"status\":\"success\",\"data\":null,\"errors\":[],\"meta\":{\"correlationId\":\""
                + AcceptedCorrelationId + "\"}}";
            ApiException error = null;
            await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => DocumentsAt(baseUrl).GetDocumentProcessingResultByCorrelationIdAsync(AcceptedCorrelationId)),
                new Reply(307, body));

            Assert.Equal(307, error.ErrorCode);
            Assert.Equal(body, error.ErrorContent);
            Assert.Equal("Error calling GetDocumentProcessingResultByCorrelationId: " + body, error.Message);
        }

        [Fact]
        public async Task GeneratedCall_Guard_A204OperationStillCompletes()
        {
            var requests = await CaptureRequestsAsync(
                baseUrl => new ChatApi(new Configuration { BasePath = baseUrl }).DeleteChatSessionAsync(Guid.NewGuid()),
                new Reply(204, ""));

            Assert.Equal("DELETE", Assert.Single(requests).Method);
        }

        [Fact]
        public async Task GeneratedCall_New_ARefusedConnectionThrowsItsOwnException()
        {
            var documents = DocumentsAt(RefusingBaseUrl());

            await Assert.ThrowsAsync<HttpRequestException>(
                () => documents.GetDocumentProcessingResultByCorrelationIdAsync(AcceptedCorrelationId));
            await Assert.ThrowsAsync<HttpRequestException>(
                () => documents.GetDocumentProcessingResultByCorrelationIdWithHttpInfoAsync(AcceptedCorrelationId));
            Assert.Throws<HttpRequestException>(
                () => documents.GetDocumentProcessingResultByCorrelationId(AcceptedCorrelationId));
        }

        [Fact]
        public async Task GeneratedCall_New_ACancelledCallThrowsOperationCanceledException()
        {
            using (var cancellation = new CancellationTokenSource())
            {
                cancellation.Cancel();

                await Assert.ThrowsAnyAsync<OperationCanceledException>(
                    () => DocumentsAt(RefusingBaseUrl()).GetDocumentProcessingResultByCorrelationIdAsync(
                        AcceptedCorrelationId, 0, cancellation.Token));
            }
        }
    }
}
