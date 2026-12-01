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

        /// <summary>Real-time waits so the stopwatch deadline passes after a few polls.</summary>
        private static ProcessDocumentOptions ShortDeadlineOptions()
        {
            return new ProcessDocumentOptions
            {
                TimeoutSeconds = 0.05,
                Delay = (wait, ct) => Task.Delay(TimeSpan.FromMilliseconds(15), ct),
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
