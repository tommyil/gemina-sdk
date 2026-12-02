using System;
using System.IO;
using System.Net;
using System.Threading;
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

        /// <summary>
        /// The API's answer to a poll for a correlation that is missing or not the
        /// caller's (a wrong id, another API key), as production sends it.
        /// </summary>
        private static string CorrelationNotFoundBody =>
            "{\"status\":\"failed\",\"meta\":{\"externalId\":null,\"correlationId\":\"" + AcceptedCorrelationId
            + "\",\"userId\":null},\"data\":null,"
            + "\"errors\":[{\"error_code\":\"CORRELATION_NOT_FOUND_ERROR\",\"description\":\"Unable to locate the requested correlation.\"}],"
            + "\"servedAt\":\"2026-12-02T10:00:00.000000\",\"servedAtTimestamp\":1796205600.0}";

        [Fact]
        public async Task WaitForProcessingResult_New_TheLookup404IsTheHttpErrorAtOnce()
        {
            // Review round 2 (#1): meta is a non-null object, so the poll's reader
            // took the lookup failure for a failed document.
            ApiException error = null;
            var requests = await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => new GeminaClient("probe-key", baseUrl).WaitForProcessingResultAsync(AcceptedCorrelationId, NoWait())),
                new Reply(404, CorrelationNotFoundBody));

            Assert.Single(requests); // CaptureRequestsAsync also fails on a 2nd
            Assert.Equal(404, error.ErrorCode);
            Assert.Equal(CorrelationNotFoundBody, error.ErrorContent);
            Assert.Equal("Error calling GetDocumentProcessingResultByCorrelationId: " + CorrelationNotFoundBody, error.Message);
        }

        [Fact]
        public async Task WaitForProcessingResult_Guard_A404WithoutTheLookupEnvelopeIsRetriedThenRethrown()
        {
            // A 404 from a proxy (no envelope) stays a transient failure.
            const string body = "{\"detail\":\"Not Found\"}";
            ApiException error = null;
            await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => new GeminaClient("probe-key", baseUrl).WaitForProcessingResultAsync(AcceptedCorrelationId, NoWait())),
                new Reply(404, body),
                new Reply(404, body),
                new Reply(404, body));

            Assert.Equal(404, error.ErrorCode);
            Assert.Equal(body, error.ErrorContent);
        }

        [Fact]
        public async Task ProcessDocument_New_TheLookup404OnTheFirstPollIsTheHttpErrorAtOnce()
        {
            ApiException error = null;
            var requests = await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => new GeminaClient("probe-key", baseUrl).ProcessDocumentAsync(
                        GeminaDocumentSource.FromStream(new MemoryStream(PngBytes)), Types, NoWait())),
                new Reply(202, AcceptedBody),
                new Reply(404, CorrelationNotFoundBody));

            Assert.Equal(("POST", "/api/v1/documents/requests"), (requests[0].Method, requests[0].Path));
            Assert.Equal(("GET", $"/api/v1/documents/results/{AcceptedCorrelationId}"), (requests[1].Method, requests[1].Path));
            Assert.Equal(404, error.ErrorCode);
            Assert.Equal(CorrelationNotFoundBody, error.ErrorContent);
        }

        /// <summary>
        /// The API's answer to a poll whose API key is revoked or unknown, as
        /// production sends it: a 403 whose meta is an object of nulls.
        /// </summary>
        private const string RevokedKeyBody =
            "{\"servedAt\":\"2026-12-02T10:00:00.000000\",\"servedAtTimestamp\":1796205600.0,\"createdAt\":null,\"createdAtTimestamp\":null,"
            + "\"status\":\"failed\",\"meta\":{\"externalId\":null,\"correlationId\":null,\"userId\":null},\"data\":null,"
            + "\"errors\":[{\"error_code\":\"ACCESS_DENIED_ERROR\",\"description\":\"Access Denied: API Key has been revoked or expired. Create a key at https://console.gemina.co/api-keys\"}]}";

        /// <summary>The same 403 for a source IP outside the API key's allowlist.</summary>
        private const string IpNotAllowedBody =
            "{\"servedAt\":\"2026-12-02T10:00:00.000000\",\"servedAtTimestamp\":1796205600.0,\"createdAt\":null,\"createdAtTimestamp\":null,"
            + "\"status\":\"failed\",\"meta\":{\"externalId\":null,\"correlationId\":null,\"userId\":null},\"data\":null,"
            + "\"errors\":[{\"error_code\":\"IP_NOT_ALLOWED\",\"description\":\"IP Not Allowed: Access Denied: source IP not in this API key's IP allowlist. Add the IP to the allowlist or disable it. Manage keys at https://console.gemina.co/api-keys\"}]}";

        [Theory]
        [InlineData(RevokedKeyBody)]
        [InlineData(IpNotAllowedBody)]
        public async Task WaitForProcessingResult_New_ARejectedApiKeyIsTheHttpErrorAtOnce(string body)
        {
            // Review round 3 (#1): its meta is an object of nulls, so the poll's
            // reader took the key rejection for a failed document.
            ApiException error = null;
            var requests = await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => new GeminaClient("probe-key", baseUrl).WaitForProcessingResultAsync(AcceptedCorrelationId, NoWait())),
                new Reply(403, body));

            Assert.Single(requests); // CaptureRequestsAsync also fails on a 2nd
            Assert.Equal(403, error.ErrorCode);
            Assert.Equal(body, error.ErrorContent);
            Assert.Equal("Error calling GetDocumentProcessingResultByCorrelationId: " + body, error.Message);
        }

        [Fact]
        public async Task ProcessDocument_New_ARejectedApiKeyOnTheFirstPollIsTheHttpErrorAtOnce()
        {
            ApiException error = null;
            var requests = await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => new GeminaClient("probe-key", baseUrl).ProcessDocumentAsync(
                        GeminaDocumentSource.FromStream(new MemoryStream(PngBytes)), Types, NoWait())),
                new Reply(202, AcceptedBody),
                new Reply(403, RevokedKeyBody));

            Assert.Equal(("POST", "/api/v1/documents/requests"), (requests[0].Method, requests[0].Path));
            Assert.Equal(("GET", $"/api/v1/documents/results/{AcceptedCorrelationId}"), (requests[1].Method, requests[1].Path));
            Assert.Equal(403, error.ErrorCode);
            Assert.Equal(RevokedKeyBody, error.ErrorContent);
        }

        [Fact]
        public async Task GetProcessingResult_New_ARejectedApiKeyIsTheHttpError()
        {
            // The one-shot read shares the poll's reader.
            ApiException error = null;
            var requests = await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => new GeminaClient("probe-key", baseUrl).GetProcessingResultAsync(AcceptedCorrelationId)),
                new Reply(403, RevokedKeyBody));

            Assert.Single(requests);
            Assert.Equal(403, error.ErrorCode);
            Assert.Equal(RevokedKeyBody, error.ErrorContent);
        }

        [Fact]
        public async Task WaitForProcessingResult_Guard_AFailedResultServedAs403UnderAnotherCodeStaysTheProcessingError()
        {
            // Only the key rejection's error codes are final: a failed result
            // replayed as a 403 is still that document's result.
            var body = FailedEnvelope("PROCESSING_ERROR", "unreadable document", AcceptedMeta);
            GeminaProcessingException error = null;
            var requests = await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<GeminaProcessingException>(
                    () => new GeminaClient("probe-key", baseUrl).WaitForProcessingResultAsync(AcceptedCorrelationId, NoWait())),
                new Reply(403, body));

            Assert.Single(requests);
            Assert.Equal(AcceptedCorrelationId, error.Result.Meta.CorrelationId);
        }

        [Fact]
        public async Task WaitForProcessingResult_Guard_A403WithoutTheEnvelopeIsRetriedThenRethrown()
        {
            // A 403 from a proxy or firewall (no envelope) stays a transient failure.
            const string body = "<html><body><h1>403 Forbidden</h1></body></html>";
            ApiException error = null;
            await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<ApiException>(
                    () => new GeminaClient("probe-key", baseUrl).WaitForProcessingResultAsync(AcceptedCorrelationId, NoWait())),
                new Reply(403, body),
                new Reply(403, body),
                new Reply(403, body));

            Assert.Equal(403, error.ErrorCode);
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
        public async Task WaitForIndexingReady_New_A200JsonNullIsMalformedAtOnce()
        {
            // Review round 2 (#7): the typed call reads `null` as no result, and
            // that ApiException was retried 3 times instead of being the
            // malformed-response error a body without meta is.
            GeminaException error = null;
            var requests = await CaptureRequestsAsync(
                async baseUrl => error = await Assert.ThrowsAsync<GeminaException>(
                    () => new GeminaClient("probe-key", baseUrl).WaitForIndexingReadyAsync("invoice-42", "end-user-7", NoWait())),
                new Reply(200, "null"));

            Assert.Single(requests); // CaptureRequestsAsync also fails on a 2nd
            Assert.Equal("Malformed server response: the retrieval query response has no meta", error.Message);
            Assert.Equal(200, error.HttpStatus);
            Assert.Equal("null", error.ResponseBody);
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

        [Fact]
        public async Task WaitForProcessingResult_KnownDifference_AnHttpClientTimeoutIsCancellationAndNotRetried()
        {
            // Pins a known C# difference (CHANGELOG "Not changed, known"): the
            // configured HTTP timeout surfaces as OperationCanceledException,
            // which the poll treats as cancellation: one request, no retry.
            var port = JsonResponseServer.GetFreePort();
            var prefix = $"http://127.0.0.1:{port}/";
            var requests = 0;
            using (var listener = new HttpListener())
            {
                listener.Prefixes.Add(prefix);
                listener.Start();
                // Accepts every request and never answers it.
                var accepting = Task.Run(async () =>
                {
                    while (true)
                    {
                        await listener.GetContextAsync();
                        Interlocked.Increment(ref requests);
                    }
                });

                var client = new GeminaClient("probe-key", prefix.TrimEnd('/'));
                client.Configuration.Timeout = TimeSpan.FromMilliseconds(300);

                await Assert.ThrowsAnyAsync<OperationCanceledException>(
                    () => client.WaitForProcessingResultAsync(AcceptedCorrelationId, NoWait()));

                listener.Stop();
                // Stopping the listener faults the pending accept; observe it, it is expected.
                _ = accepting.ContinueWith(
                    accept => accept.Exception,
                    TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously);
            }

            Assert.Equal(1, Volatile.Read(ref requests));
        }

        [Fact]
        public async Task WaitForProcessingResult_KnownDifference_TheReaderTakesAResultShaped307AsAResult()
        {
            // Pins a known C# difference (CHANGELOG "Not changed, known"): the
            // poll's own reader (DocumentTransport.HandleResponse) treats only
            // >= 400 as an error, so a result-shaped 307 without Location reads
            // as the result. The submits and typed generated calls raise the
            // ApiException for it.
            DocumentProcessingResultOutDTO result = null;
            var requests = await CaptureRequestsAsync(
                async baseUrl => result = await new GeminaClient("probe-key", baseUrl)
                    .WaitForProcessingResultAsync(AcceptedCorrelationId, NoWait()),
                new Reply(307, SuccessBody));

            Assert.Equal(ResponseStatus.Success, result.Status);
            Assert.Single(requests);
        }
    }
}
