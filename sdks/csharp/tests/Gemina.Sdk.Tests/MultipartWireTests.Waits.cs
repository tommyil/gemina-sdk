using System;
using System.Threading.Tasks;
using Gemina.Sdk.Client;
using Gemina.Sdk.Model;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// The two waits (0.19.0) on the wire, through the real generated stack.
    /// New: the methods did not exist on 0.18.0.
    /// </summary>
    public partial class MultipartWireTests
    {
        private static ProcessDocumentOptions NoWait()
        {
            return new ProcessDocumentOptions { Delay = (wait, ct) => Task.CompletedTask, Random = () => 0.5 };
        }

        private static string QueryBody(string indexingState)
        {
            return "{\"items\":[],\"meta\":{\"mode\":\"structured\",\"count\":0,\"skip\":0,\"limit\":1,"
                + "\"indexingReady\":" + (indexingState == "ready" ? "true" : "false")
                + ",\"indexingState\":\"" + indexingState + "\"}}";
        }

        [Fact]
        public async Task WaitForProcessingResult_New_GetsOnlyTheGivenIdUntilTerminal()
        {
            var success = "{\"status\":\"success\",\"data\":null,\"errors\":[],\"meta\":{\"correlationId\":\""
                + AcceptedCorrelationId + "\"}}";
            DocumentProcessingResultOutDTO result = null;
            var requests = await CaptureRequestsAsync(
                async baseUrl => result = await new GeminaClient("probe-key", baseUrl)
                    .WaitForProcessingResultAsync(AcceptedCorrelationId, NoWait()),
                new Reply(202, AcceptedBody),
                new Reply(200, success));

            Assert.Equal(ResponseStatus.Success, result.Status);
            Assert.All(requests, r => Assert.Equal(("GET", $"/api/v1/documents/results/{AcceptedCorrelationId}"), (r.Method, r.Path)));
        }

        [Theory]
        [InlineData(401, "AUTHENTICATION_ERROR")]
        [InlineData(429, "RATE_LIMIT_ERROR")]
        public async Task WaitForProcessingResult_Guard_AnEnvelopeWithNullMetaWhilePollingIsRetriedThenRethrown(
            int status, string errorCode)
        {
            // Contract §2 step 4a: while polling, the API's envelope with meta: null
            // (auth, rate limit) is a transient failure, not the terminal result.
            var body = FailedEnvelope(errorCode, "rejected", null);
            ApiException error = null;
            await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => new GeminaClient("probe-key", baseUrl).WaitForProcessingResultAsync(AcceptedCorrelationId, NoWait())),
                new Reply(status, body),
                new Reply(status, body),
                new Reply(status, body));

            Assert.Equal(status, error.ErrorCode);
            Assert.Equal(body, error.ErrorContent);
        }

        [Fact]
        public async Task WaitForProcessingResult_KnownDifference_AnUnreadable200PollBodyIsRetriedThenRethrown()
        {
            // Pins a known cross-SDK difference (contract §2 "One wait schedule"):
            // a poll failure is each SDK's own, and in C# that is any error but the
            // processing error and cancellation. So a 200 the result model can't
            // read is a transient failure here: polled 3 times, the 3rd rethrown
            // (DocumentTransport's own read: Newtonsoft's error, not an ApiException).
            // Python, Java and PHP end the wait at once with the decoder's error.
            var unreadable = "{\"status\":\"success\",\"errors\":[],\"meta\":{\"correlationId\":\""
                + AcceptedCorrelationId + "\"},\"data\":{\"extractions\":1}}";
            JsonSerializationException error = null;
            var requests = await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<JsonSerializationException>(
                    () => new GeminaClient("probe-key", baseUrl).WaitForProcessingResultAsync(AcceptedCorrelationId, NoWait())),
                new Reply(200, unreadable),
                new Reply(200, unreadable),
                new Reply(200, unreadable));

            Assert.NotNull(error);
            Assert.Equal(3, requests.Count); // CaptureRequestsAsync also fails on a 4th
            Assert.All(requests, r => Assert.Equal(("GET", $"/api/v1/documents/results/{AcceptedCorrelationId}"), (r.Method, r.Path)));
        }

        [Fact]
        public async Task WaitForIndexingReady_New_AResponseWithoutMetaIsMalformedAtOnce()
        {
            GeminaException error = null;
            await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<GeminaException>(
                    () => new GeminaClient("probe-key", baseUrl).WaitForIndexingReadyAsync("invoice-42", "end-user-7", NoWait())),
                new Reply(200, "{\"items\":[]}"));

            Assert.Equal("Malformed server response: the retrieval query response has no meta", error.Message);
        }

        [Fact]
        public async Task WaitForIndexingReady_New_PostsTheExactScopeAndReadsTheReadyMeta()
        {
            QueryMetaDTO meta = null;
            var requests = await CaptureRequestsAsync(
                async baseUrl => meta = await new GeminaClient("probe-key", baseUrl)
                    .WaitForIndexingReadyAsync("invoice-42", "end-user-7", NoWait()),
                new Reply(200, QueryBody("preparing")),
                new Reply(200, QueryBody("ready")));

            Assert.Equal(QueryMetaDTO.IndexingStateEnum.Ready, meta.IndexingState);
            Assert.Equal(2, requests.Count);
            foreach (var request in requests)
            {
                Assert.Equal(("POST", "/api/v1/retrieval/query"), (request.Method, request.Path));
                var body = JObject.Parse(request.Body);
                Assert.Equal("structured", (string)body["mode"]);
                Assert.Equal(1, (int)body["limit"]);
                Assert.Equal("invoice-42", (string)body["filters"]["externalId"]);
                Assert.Equal("end-user-7", (string)body["filters"]["endUserId"]);
            }
        }

        [Fact]
        public async Task WaitForIndexingReady_New_AStateThisSdkDoesntKnowThrowsUnknownState()
        {
            GeminaIndexingException error = null;
            await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<GeminaIndexingException>(
                    () => new GeminaClient("probe-key", baseUrl).WaitForIndexingReadyAsync("invoice-42", "end-user-7", NoWait())),
                new Reply(200, QueryBody("archived")));

            Assert.Equal(GeminaIndexingReason.UnknownState, error.Reason);
        }
    }
}
