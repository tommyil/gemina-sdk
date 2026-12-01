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
    /// <see cref="GeminaClient.WaitForProcessingResultAsync"/> (0.19.0, contract
    /// §2). Both are new: every test here failed to compile on 0.18.0.
    /// </summary>
    public class GeminaWaitTests
    {
        private static DocumentProcessingResultOutDTO Result(ResponseStatus status, Guid correlationId)
        {
            return new DocumentProcessingResultOutDTO(
                data: new DocumentDataOutDTO(new List<ExtractionProcessingResultOutDTO>()),
                meta: new DocumentProcessingMetaOutDTO(correlationId: correlationId),
                status: status);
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

        private static GeminaClient ClientWith(Mock<IDocumentTransport> transport = null)
        {
            var client = new GeminaClient("test-api-key", "https://api.example.test");
            client.Transport = (transport ?? new Mock<IDocumentTransport>(MockBehavior.Strict)).Object;
            client.Documents = new Mock<IDocumentApi>(MockBehavior.Strict).Object;
            return client;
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
    }
}
