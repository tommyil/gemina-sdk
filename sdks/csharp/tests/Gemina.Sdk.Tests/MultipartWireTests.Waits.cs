using System;
using System.Threading.Tasks;
using Gemina.Sdk.Model;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// The waits (0.19.0) on the wire, through the real generated stack.
    /// New: the methods did not exist on 0.18.0.
    /// </summary>
    public partial class MultipartWireTests
    {
        private static ProcessDocumentOptions NoWait()
        {
            return new ProcessDocumentOptions { Delay = (wait, ct) => Task.CompletedTask, Random = () => 0.5 };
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
    }
}
