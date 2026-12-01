using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using Gemina.Sdk.Api;
using Gemina.Sdk.Client;
using Gemina.Sdk.Model;
using Moq;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// <see cref="GeminaClient.WaitForProcessingResultAsync"/> and
    /// <see cref="GeminaClient.WaitForIndexingReadyAsync"/> (0.19.0, contract
    /// §2 and §2b). Both are new: every test here failed to compile on 0.18.0.
    /// </summary>
    public class GeminaWaitTests
    {
        private const string ExternalId = "invoice-42";
        private const string EndUserId = "end-user-7";

        private static DocumentProcessingResultOutDTO Result(ResponseStatus status, Guid correlationId)
        {
            return new DocumentProcessingResultOutDTO(
                data: new DocumentDataOutDTO(new List<ExtractionProcessingResultOutDTO>()),
                meta: new DocumentProcessingMetaOutDTO(correlationId: correlationId),
                status: status);
        }

        private static RetrievalQueryOutDTO Query(QueryMetaDTO.IndexingStateEnum? state)
        {
            return new RetrievalQueryOutDTO(
                items: new List<QueryResultItemDTO>(),
                meta: new QueryMetaDTO(
                    count: 0,
                    indexingReady: state.HasValue ? state == QueryMetaDTO.IndexingStateEnum.Ready : (bool?)null,
                    indexingState: state,
                    limit: 1,
                    mode: "structured"));
        }

        private static ProcessDocumentOptions FakeDelayOptions(List<TimeSpan> delays)
        {
            return new ProcessDocumentOptions
            {
                Delay = (wait, ct) =>
                {
                    delays.Add(wait);
                    return Task.CompletedTask;
                },
                Random = () => 0.5, // jitter factor exactly 1.0
            };
        }

        /// <summary>
        /// Real-time waits of the length requested, so the deadline passes
        /// after a few polls. The waits fit the deadline: the poll loop counts
        /// every requested wait against it, so a fake delay shorter than the
        /// wait it was asked for would end the wait before any poll.
        /// </summary>
        private static ProcessDocumentOptions ShortDeadlineOptions()
        {
            return new ProcessDocumentOptions
            {
                TimeoutSeconds = 0.05,
                InitialIntervalSeconds = 0.015,
                MaxIntervalSeconds = 0.015,
                Delay = (wait, ct) => Task.Delay(wait, ct),
                Random = () => 0.5,
            };
        }

        private static GeminaClient ClientWith(Mock<IDocumentTransport> transport = null, Mock<IRetrievalApi> retrieval = null)
        {
            var client = new GeminaClient("test-api-key", "https://api.example.test");
            client.Transport = (transport ?? new Mock<IDocumentTransport>(MockBehavior.Strict)).Object;
            client.Documents = new Mock<IDocumentApi>(MockBehavior.Strict).Object;
            client.Retrieval = (retrieval ?? new Mock<IRetrievalApi>(MockBehavior.Strict)).Object;
            return client;
        }

        private static Moq.Language.ISetupSequentialResult<Task<RetrievalQueryOutDTO>> SetupQueries(
            Mock<IRetrievalApi> retrieval)
        {
            return retrieval.SetupSequence(r => r.RetrievalQueryAsync(
                It.IsAny<RetrievalQueryInDTO>(), It.IsAny<int>(), It.IsAny<CancellationToken>()));
        }

        // ---- WaitForProcessingResultAsync ----

        [Fact]
        public async Task WaitForProcessingResult_PollsTheGivenIdUntilSuccessWithoutSubmitting()
        {
            var correlationId = Guid.NewGuid();
            var success = Result(ResponseStatus.Success, correlationId);
            var transport = new Mock<IDocumentTransport>(MockBehavior.Strict); // a submit would throw
            transport.SetupSequence(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()))
                .ReturnsAsync(Result(ResponseStatus.Pending, correlationId))
                .ReturnsAsync(Result(ResponseStatus.InProcess, correlationId))
                .ReturnsAsync(success);
            var delays = new List<TimeSpan>();

            var result = await ClientWith(transport).WaitForProcessingResultAsync(correlationId, FakeDelayOptions(delays));

            Assert.Same(success, result);
            Assert.Equal(new[] { 2.0, 3.0, 4.5 }, delays.ConvertAll(d => d.TotalSeconds));
            transport.Verify(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()), Times.Exactly(3));
        }

        [Fact]
        public async Task WaitForProcessingResult_AFailedResultThrowsTheProcessingError()
        {
            var correlationId = Guid.NewGuid();
            var failed = Result(ResponseStatus.Failed, correlationId);
            var transport = new Mock<IDocumentTransport>(MockBehavior.Strict);
            transport.Setup(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>())).ReturnsAsync(failed);

            var error = await Assert.ThrowsAsync<GeminaProcessingException>(
                () => ClientWith(transport).WaitForProcessingResultAsync(correlationId, FakeDelayOptions(new List<TimeSpan>())));

            Assert.Same(failed, error.Result);
        }

        [Fact]
        public async Task WaitForProcessingResult_AFailedResultServedAsAnHttpErrorIsNotRetried()
        {
            var correlationId = Guid.NewGuid();
            var thrown = new GeminaProcessingException(Result(ResponseStatus.Failed, correlationId));
            var transport = new Mock<IDocumentTransport>(MockBehavior.Strict);
            transport.Setup(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>())).ThrowsAsync(thrown);

            var error = await Assert.ThrowsAsync<GeminaProcessingException>(
                () => ClientWith(transport).WaitForProcessingResultAsync(correlationId, FakeDelayOptions(new List<TimeSpan>())));

            Assert.Same(thrown, error);
            transport.Verify(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()), Times.Once);
        }

        [Fact]
        public async Task WaitForProcessingResult_TimeoutCarriesTheIdAndTheLastPolledResult()
        {
            var correlationId = Guid.NewGuid();
            var transport = new Mock<IDocumentTransport>(MockBehavior.Strict);
            transport.Setup(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()))
                .ReturnsAsync(() => Result(ResponseStatus.InProcess, correlationId));

            var error = await Assert.ThrowsAsync<GeminaTimeoutException>(
                () => ClientWith(transport).WaitForProcessingResultAsync(correlationId, ShortDeadlineOptions()));

            Assert.Equal(correlationId, error.CorrelationId);
            Assert.Equal(ResponseStatus.InProcess, error.LastResult.Status);
        }

        [Fact]
        public async Task WaitForProcessingResult_ATimeoutBeforeAnyPollCarriesNoResult()
        {
            var correlationId = Guid.NewGuid();
            var options = ShortDeadlineOptions();
            options.TimeoutSeconds = 0; // the deadline has passed before the first wait

            var error = await Assert.ThrowsAsync<GeminaTimeoutException>(
                () => ClientWith().WaitForProcessingResultAsync(correlationId, options));

            Assert.Equal(correlationId, error.CorrelationId);
            Assert.Null(error.LastResult);
        }

        [Fact]
        public async Task WaitForProcessingResult_BlipsAreRetriedAndThreeInARowRethrownUnchanged()
        {
            var correlationId = Guid.NewGuid();
            var last = new ApiException(503, "third");
            var transport = new Mock<IDocumentTransport>(MockBehavior.Strict);
            transport.SetupSequence(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()))
                .ThrowsAsync(new ApiException(502, "first"))
                .ThrowsAsync(new ApiException(503, "second"))
                .ThrowsAsync(last);

            var error = await Assert.ThrowsAsync<ApiException>(
                () => ClientWith(transport).WaitForProcessingResultAsync(correlationId, FakeDelayOptions(new List<TimeSpan>())));

            Assert.Same(last, error);
        }

        // ---- The shared poll loop's deadline (0.19.0 review round 1) ----

        /// <summary>A poll that answers only when its token is cancelled.</summary>
        private static async Task<DocumentProcessingResultOutDTO> UnansweredPollAsync(CancellationToken token)
        {
            await Task.Delay(Timeout.InfiniteTimeSpan, token).ConfigureAwait(false);
            throw new InvalidOperationException("unreachable: an infinite delay ends only by cancellation");
        }

        [Fact]
        public async Task Poll_New_AWaitLongerThanTheDeadlineIsCutToItAndNothingIsSent()
        {
            var delays = new List<TimeSpan>();
            var options = FakeDelayOptions(delays);
            options.TimeoutSeconds = 1;
            options.InitialIntervalSeconds = 2;

            // Strict transport with no setup: any poll would throw.
            var error = await Assert.ThrowsAsync<GeminaTimeoutException>(
                () => ClientWith().WaitForProcessingResultAsync(Guid.NewGuid(), options));

            Assert.Null(error.LastResult);
            var wait = Assert.Single(delays);
            Assert.InRange(wait.TotalSeconds, 0.99, 1.0); // the budget left, less the few ticks already spent
        }

        [Fact]
        public async Task Poll_New_AFailureThatEndsPastTheDeadlineIsTheTimeoutNotTheThirdFailure()
        {
            var correlationId = Guid.NewGuid();
            var transport = new Mock<IDocumentTransport>(MockBehavior.Strict);
            transport.SetupSequence(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()))
                .ThrowsAsync(new ApiException(503, "first"))
                .ThrowsAsync(new ApiException(503, "second"))
                .Returns(async () =>
                {
                    // Ignores its token: fails only after the deadline has passed.
                    await Task.Delay(TimeSpan.FromMilliseconds(400));
                    throw new ApiException(503, "third");
                });
            var delays = new List<TimeSpan>();
            var options = FakeDelayOptions(delays);
            options.TimeoutSeconds = 2.0 + 3.0 + 4.5 + 0.2; // three waits, then 0.2 s for the third request

            var error = await Assert.ThrowsAsync<GeminaTimeoutException>(
                () => ClientWith(transport).WaitForProcessingResultAsync(correlationId, options));

            Assert.Equal(correlationId, error.CorrelationId);
            transport.Verify(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()), Times.Exactly(3));
        }

        [Fact]
        public async Task Poll_New_ARequestOutlivingTheDeadlineEndsInTheTimeoutAfterThatOneRequest()
        {
            var correlationId = Guid.NewGuid();
            var transport = new Mock<IDocumentTransport>(MockBehavior.Strict);
            transport.Setup(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()))
                .Returns((Guid id, CancellationToken token) => UnansweredPollAsync(token));
            var delays = new List<TimeSpan>();
            var options = FakeDelayOptions(delays);
            options.TimeoutSeconds = 2.3; // one 2 s wait, then 0.3 s for the request

            // The caller's own token fires only if the request is never bounded.
            using (var caller = new CancellationTokenSource(TimeSpan.FromSeconds(10)))
            {
                var error = await Assert.ThrowsAsync<GeminaTimeoutException>(
                    () => ClientWith(transport).WaitForProcessingResultAsync(correlationId, options, caller.Token));

                Assert.False(caller.IsCancellationRequested);
                Assert.Equal(correlationId, error.CorrelationId);
                Assert.Null(error.LastResult);
            }

            Assert.Equal(new[] { 2.0 }, delays.ConvertAll(d => d.TotalSeconds));
            transport.Verify(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()), Times.Once);
        }

        [Fact]
        public async Task Poll_KnownDifference_TheTimeoutAfterAFailedAttemptHasNoInnerException()
        {
            // Pins a known C# difference (CHANGELOG "Not changed, known"): a failed
            // attempt that ends past the deadline raises GeminaTimeoutException,
            // which does not chain that attempt's error.
            var correlationId = Guid.NewGuid();
            var transport = new Mock<IDocumentTransport>(MockBehavior.Strict);
            transport.Setup(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()))
                .Returns(async () =>
                {
                    // Ignores its token: fails only after the deadline has passed.
                    await Task.Delay(TimeSpan.FromMilliseconds(400));
                    throw new ApiException(503, "past the deadline");
                });
            var options = FakeDelayOptions(new List<TimeSpan>());
            options.TimeoutSeconds = 2.0 + 0.2; // one wait, then 0.2 s for the request

            var error = await Assert.ThrowsAsync<GeminaTimeoutException>(
                () => ClientWith(transport).WaitForProcessingResultAsync(correlationId, options));

            Assert.Null(error.InnerException);
            transport.Verify(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()), Times.Once);
        }

        [Fact]
        public async Task Poll_Guard_TheCallersOwnCancellationDuringARequestStaysCancellation()
        {
            var correlationId = Guid.NewGuid();
            var transport = new Mock<IDocumentTransport>(MockBehavior.Strict);
            transport.Setup(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()))
                .Returns((Guid id, CancellationToken token) => UnansweredPollAsync(token));

            using (var caller = new CancellationTokenSource(TimeSpan.FromMilliseconds(200)))
            {
                await Assert.ThrowsAnyAsync<OperationCanceledException>(
                    () => ClientWith(transport).WaitForProcessingResultAsync(
                        correlationId, FakeDelayOptions(new List<TimeSpan>()), caller.Token));
            }

            transport.Verify(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()), Times.Once);
        }

        [Fact]
        public async Task Poll_New_TheFirstWaitIsCappedByTheMaxInterval()
        {
            var correlationId = Guid.NewGuid();
            var transport = new Mock<IDocumentTransport>(MockBehavior.Strict);
            transport.Setup(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()))
                .ReturnsAsync(Result(ResponseStatus.Success, correlationId));
            var delays = new List<TimeSpan>();
            var options = FakeDelayOptions(delays);
            options.InitialIntervalSeconds = 60;
            options.MaxIntervalSeconds = 5;

            await ClientWith(transport).WaitForProcessingResultAsync(correlationId, options);

            Assert.Equal(new[] { 5.0 }, delays.ConvertAll(d => d.TotalSeconds));
        }

        [Fact]
        public async Task WaitForProcessingResult_New_AStatusThisSdkDoesntKnowKeepsPolling()
        {
            var correlationId = Guid.NewGuid();
            var success = Result(ResponseStatus.Success, correlationId);
            var transport = new Mock<IDocumentTransport>(MockBehavior.Strict);
            transport.SetupSequence(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()))
                .ReturnsAsync(Result(ResponseStatus.UnknownDefaultOpenApi, correlationId))
                .ReturnsAsync(success);

            var result = await ClientWith(transport).WaitForProcessingResultAsync(
                correlationId, FakeDelayOptions(new List<TimeSpan>()));

            Assert.Same(success, result);
            transport.Verify(t => t.GetResultAsync(correlationId, It.IsAny<CancellationToken>()), Times.Exactly(2));
        }

        [Fact]
        public void TimeoutError_New_NamesTheWaitToResumeWith()
        {
            var correlationId = Guid.NewGuid();

            var error = new GeminaTimeoutException(correlationId, null, 300);

            Assert.Contains("WaitForProcessingResultAsync", error.Message);
            Assert.Contains(correlationId.ToString(), error.Message);
        }

        // ---- WaitForIndexingReadyAsync ----

        [Fact]
        public async Task WaitForIndexingReady_SendsAnExactStructuredQueryForOneDocument()
        {
            var retrieval = new Mock<IRetrievalApi>(MockBehavior.Strict);
            var sent = new List<RetrievalQueryInDTO>();
            retrieval.Setup(r => r.RetrievalQueryAsync(It.IsAny<RetrievalQueryInDTO>(), It.IsAny<int>(), It.IsAny<CancellationToken>()))
                .Callback<RetrievalQueryInDTO, int, CancellationToken>((body, index, ct) => sent.Add(body))
                .ReturnsAsync(Query(QueryMetaDTO.IndexingStateEnum.Ready));

            await ClientWith(retrieval: retrieval).WaitForIndexingReadyAsync(ExternalId, EndUserId, FakeDelayOptions(new List<TimeSpan>()));
            await ClientWith(retrieval: retrieval).WaitForIndexingReadyAsync(ExternalId, options: FakeDelayOptions(new List<TimeSpan>()));

            Assert.Equal(2, sent.Count);
            Assert.All(sent, body =>
            {
                Assert.Equal(RetrievalQueryInDTO.ModeEnum.Structured, body.Mode);
                Assert.Equal(1, body.Limit);
                Assert.Equal(ExternalId, body.Filters.ExternalId);
            });
            Assert.Equal(EndUserId, sent[0].Filters.EndUserId);
            Assert.Null(sent[1].Filters.EndUserId); // a pinned session token supplies it
        }

        [Fact]
        public async Task WaitForIndexingReady_ReturnsTheReadyMetaAfterPreparing()
        {
            var ready = Query(QueryMetaDTO.IndexingStateEnum.Ready);
            var retrieval = new Mock<IRetrievalApi>(MockBehavior.Strict);
            SetupQueries(retrieval)
                .ReturnsAsync(Query(QueryMetaDTO.IndexingStateEnum.Preparing))
                .ReturnsAsync(Query(QueryMetaDTO.IndexingStateEnum.Preparing))
                .ReturnsAsync(ready);
            var delays = new List<TimeSpan>();

            var meta = await ClientWith(retrieval: retrieval).WaitForIndexingReadyAsync(ExternalId, EndUserId, FakeDelayOptions(delays));

            Assert.Same(ready.Meta, meta);
            Assert.Equal(new[] { 2.0, 3.0, 4.5 }, delays.ConvertAll(d => d.TotalSeconds));
        }

        [Theory]
        [InlineData(QueryMetaDTO.IndexingStateEnum.Unavailable, GeminaIndexingReason.Unavailable)]
        [InlineData(QueryMetaDTO.IndexingStateEnum.UnknownDefaultOpenApi, GeminaIndexingReason.UnknownState)]
        [InlineData(null, GeminaIndexingReason.NoState)]
        public async Task WaitForIndexingReady_AStateThatCantBecomeReadyThrowsAtOnce(
            QueryMetaDTO.IndexingStateEnum? state, string reason)
        {
            var answer = Query(state);
            var retrieval = new Mock<IRetrievalApi>(MockBehavior.Strict);
            SetupQueries(retrieval).ReturnsAsync(answer);

            var error = await Assert.ThrowsAsync<GeminaIndexingException>(
                () => ClientWith(retrieval: retrieval).WaitForIndexingReadyAsync(ExternalId, EndUserId, FakeDelayOptions(new List<TimeSpan>())));

            Assert.Equal(reason, error.Reason);
            Assert.Equal(ExternalId, error.ExternalId);
            Assert.Equal(EndUserId, error.EndUserId);
            Assert.Same(answer.Meta, error.LastMeta);
            Assert.Contains(ExternalId, error.Message);
            retrieval.Verify(
                r => r.RetrievalQueryAsync(It.IsAny<RetrievalQueryInDTO>(), It.IsAny<int>(), It.IsAny<CancellationToken>()),
                Times.Once);
        }

        [Fact]
        public async Task WaitForIndexingReady_NoStateSaysHowToGetOne()
        {
            var retrieval = new Mock<IRetrievalApi>(MockBehavior.Strict);
            SetupQueries(retrieval).ReturnsAsync(Query(null));

            var error = await Assert.ThrowsAsync<GeminaIndexingException>(
                () => ClientWith(retrieval: retrieval).WaitForIndexingReadyAsync(ExternalId, options: FakeDelayOptions(new List<TimeSpan>())));

            Assert.Equal(GeminaIndexingReason.NoState, error.Reason);
            Assert.Null(error.EndUserId);
            Assert.Contains("endUserId", error.Message);
        }

        [Fact]
        public async Task WaitForIndexingReady_TimeoutNamesTheScopeAndCarriesTheLastMeta()
        {
            var retrieval = new Mock<IRetrievalApi>(MockBehavior.Strict);
            retrieval.Setup(r => r.RetrievalQueryAsync(It.IsAny<RetrievalQueryInDTO>(), It.IsAny<int>(), It.IsAny<CancellationToken>()))
                .ReturnsAsync(() => Query(QueryMetaDTO.IndexingStateEnum.Preparing));

            var error = await Assert.ThrowsAsync<GeminaIndexingException>(
                () => ClientWith(retrieval: retrieval).WaitForIndexingReadyAsync(ExternalId, EndUserId, ShortDeadlineOptions()));

            Assert.Equal(GeminaIndexingReason.Timeout, error.Reason);
            Assert.Equal(QueryMetaDTO.IndexingStateEnum.Preparing, error.LastMeta.IndexingState);
            Assert.Contains(ExternalId, error.Message);
            Assert.Contains(EndUserId, error.Message);
        }

        [Fact]
        public async Task WaitForIndexingReady_ABlipIsRetriedOnTheSameSchedule()
        {
            var ready = Query(QueryMetaDTO.IndexingStateEnum.Ready);
            var retrieval = new Mock<IRetrievalApi>(MockBehavior.Strict);
            SetupQueries(retrieval)
                .ThrowsAsync(new ApiException(503, "upstream connect error"))
                .ReturnsAsync(ready);
            var delays = new List<TimeSpan>();

            var meta = await ClientWith(retrieval: retrieval).WaitForIndexingReadyAsync(ExternalId, EndUserId, FakeDelayOptions(delays));

            Assert.Same(ready.Meta, meta);
            Assert.Equal(new[] { 2.0, 3.0 }, delays.ConvertAll(d => d.TotalSeconds));
        }

        [Fact]
        public async Task WaitForIndexingReady_ThreeFailuresInARowRethrowTheLastUnchanged()
        {
            var last = new ApiException(429, "fair use");
            var retrieval = new Mock<IRetrievalApi>(MockBehavior.Strict);
            SetupQueries(retrieval)
                .ThrowsAsync(new ApiException(503, "first"))
                .ThrowsAsync(new ApiException(503, "second"))
                .ThrowsAsync(last);

            var error = await Assert.ThrowsAsync<ApiException>(
                () => ClientWith(retrieval: retrieval).WaitForIndexingReadyAsync(ExternalId, EndUserId, FakeDelayOptions(new List<TimeSpan>())));

            Assert.Same(last, error);
        }

        [Fact]
        public async Task WaitForIndexingReady_New_AnUnknownStateNamesTheValue()
        {
            var retrieval = new Mock<IRetrievalApi>(MockBehavior.Strict);
            SetupQueries(retrieval).ReturnsAsync(Query(QueryMetaDTO.IndexingStateEnum.UnknownDefaultOpenApi));

            var error = await Assert.ThrowsAsync<GeminaIndexingException>(
                () => ClientWith(retrieval: retrieval).WaitForIndexingReadyAsync(ExternalId, EndUserId, FakeDelayOptions(new List<TimeSpan>())));

            Assert.Equal(GeminaIndexingReason.UnknownState, error.Reason);
            Assert.Contains("UnknownDefaultOpenApi", error.Message);
        }

        [Fact]
        public async Task WaitForIndexingReady_New_AQueryWithoutMetaIsMalformedAndNotRetried()
        {
            var retrieval = new Mock<IRetrievalApi>(MockBehavior.Strict);
            var noMeta = Query(QueryMetaDTO.IndexingStateEnum.Ready);
            noMeta.Meta = null; // as the API's JSON reads without a meta key
            SetupQueries(retrieval).ReturnsAsync(noMeta);

            var error = await Assert.ThrowsAsync<GeminaException>(
                () => ClientWith(retrieval: retrieval).WaitForIndexingReadyAsync(ExternalId, EndUserId, FakeDelayOptions(new List<TimeSpan>())));

            Assert.Equal("Malformed server response: the retrieval query response has no meta", error.Message);
            retrieval.Verify(
                r => r.RetrievalQueryAsync(It.IsAny<RetrievalQueryInDTO>(), It.IsAny<int>(), It.IsAny<CancellationToken>()),
                Times.Once);
        }

        [Fact]
        public void WaitForIndexingReady_New_AnEmptyExternalIdFaultsTheReturnedTask()
        {
            Task<QueryMetaDTO> wait = null;

            var thrown = Record.Exception(() => { wait = ClientWith().WaitForIndexingReadyAsync("", EndUserId); });

            Assert.Null(thrown);
            Assert.True(wait.IsFaulted);
            Assert.IsType<ArgumentException>(wait.Exception.InnerException);
        }

        [Theory]
        [InlineData(null)]
        [InlineData("")]
        public async Task WaitForIndexingReady_AnEmptyExternalIdSendsNothing(string externalId)
        {
            await Assert.ThrowsAsync<ArgumentException>(
                () => ClientWith().WaitForIndexingReadyAsync(externalId, EndUserId)); // strict mocks: no request
        }
    }
}
