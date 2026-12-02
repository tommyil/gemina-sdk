using Gemina.Sdk.Client;
using Gemina.Sdk.Model;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// Offline tests for the transport's response mapping (contract §2.4a and
    /// result parsing): crafted HTTP status + body pairs, no network.
    /// </summary>
    public class DocumentTransportTests
    {
        private const string CorrelationId = "aacc54d2-1bee-4114-8c80-92cb5148a098";

        private const string FailedResultBody =
            "{\"status\":\"failed\"," +
            "\"meta\":{\"correlationId\":\"" + CorrelationId + "\"}," +
            "\"data\":null," +
            "\"errors\":[{\"error_code\":\"PROCESSING_ERROR\",\"description\":\"unreadable document\"}]}";

        internal const string InProcessResultBody =
            "{\"status\":\"in_process\"," +
            "\"meta\":{\"correlationId\":\"" + CorrelationId + "\"}," +
            "\"data\":null,\"errors\":[]}";

        // Mirrors a real completed poll body: purgeReason and purgedAt are null
        // until the extraction's content is purged.
        private const string SuccessBodyWithNullPurgeReason =
            "{\"status\":\"success\"," +
            "\"meta\":{\"correlationId\":\"" + CorrelationId + "\",\"documentId\":\"28677df7-033a-409f-8b70-1568ddd17ea0\"}," +
            "\"data\":{\"extractions\":[{" +
            "\"status\":\"success\"," +
            "\"meta\":{\"extractionType\":\"invoice_headers\",\"modelType\":\"velox\",\"thinking\":false," +
            "\"correction\":false,\"evaluation\":false,\"includeCoordinates\":true," +
            "\"processorClass\":\"InvoiceHeaderAnalysisProcessor\"," +
            "\"purgeAt\":\"2026-08-03T17:20:13.180624\",\"purgedAt\":null,\"purgeReason\":null}," +
            "\"values\":{\"totalAmount\":{\"value\":1572.0,\"coordinates\":null,\"confidence\":null}}," +
            "\"errors\":[]}]}," +
            "\"errors\":[]}";

        // ---- Contract §2.4a: failed usually arrives as HTTP 500 with the result as body ----

        [Fact]
        public void HandleResponse_500WithFailedResultBody_ThrowsProcessingExceptionCarryingResult()
        {
            var ex = Assert.Throws<GeminaProcessingException>(
                () => DocumentTransport.HandleResponse(500, FailedResultBody, null, "GetDocumentProcessingResultByCorrelationId"));

            Assert.Equal(ResponseStatus.Failed, ex.Result.Status);
            Assert.Equal(CorrelationId, ex.Result.Meta.CorrelationId.ToString());
            Assert.Single(ex.Result.Errors);
        }

        [Fact]
        public void HandleResponse_Submit500WithFailedResultBody_ThrowsProcessingException()
        {
            // Same mapping applies to the multipart submit path.
            var ex = Assert.Throws<GeminaProcessingException>(
                () => DocumentTransport.HandleResponse(500, FailedResultBody, null, "CreateDocumentProcessingRequest"));
            Assert.Equal(ResponseStatus.Failed, ex.Result.Status);
        }

        [Fact]
        public void HandleResponse_500WithNonResultJsonBody_ThrowsOriginalApiException()
        {
            var ex = Assert.Throws<ApiException>(
                () => DocumentTransport.HandleResponse(500, "{\"detail\":\"boom\"}", null, "GetDocumentProcessingResultByCorrelationId"));

            Assert.Equal(500, ex.ErrorCode);
            Assert.Contains("boom", (string)ex.ErrorContent);
        }

        [Fact]
        public void HandleResponse_500WithPlainTextBody_ThrowsOriginalApiException()
        {
            var ex = Assert.Throws<ApiException>(
                () => DocumentTransport.HandleResponse(500, "upstream connect error", null, "GetDocumentProcessingResultByCorrelationId"));
            Assert.Equal(500, ex.ErrorCode);
        }

        [Fact]
        public void HandleResponse_500WithNonFailedResultBody_ThrowsOriginalApiException()
        {
            // A parseable result body whose status is NOT failed keeps the transport error.
            var ex = Assert.Throws<ApiException>(
                () => DocumentTransport.HandleResponse(500, InProcessResultBody, null, "GetDocumentProcessingResultByCorrelationId"));
            Assert.Equal(500, ex.ErrorCode);
        }

        [Fact]
        public void HandleResponse_AuthErrorEnvelope_ThrowsOriginalApiExceptionNotProcessing()
        {
            // Gemina's generic error envelope (auth/quota) also says
            // status=failed but always carries meta:null — it is NOT a
            // document result and must stay a transport error, matching the
            // other language SDKs (their stricter deserializers reject it).
            const string authEnvelope =
                "{\"servedAt\":\"2026-07-04T16:03:00.189227\",\"status\":\"failed\"," +
                "\"meta\":null,\"data\":null," +
                "\"errors\":[{\"error_code\":\"UNAUTHORIZED_ERROR\"," +
                "\"description\":\"API Key Unauthorized: Missing API Key\"}]}";

            var ex = Assert.Throws<ApiException>(
                () => DocumentTransport.HandleResponse(401, authEnvelope, null, "GetDocumentProcessingResultByCorrelationId"));
            Assert.Equal(401, ex.ErrorCode);
        }

        // ---- The lookup 404: a correlation that is missing or not the caller's ----

        private const string CorrelationNotFoundEnvelope =
            "{\"status\":\"failed\",\"meta\":{\"externalId\":null,\"correlationId\":\"" + CorrelationId + "\",\"userId\":null}," +
            "\"data\":null,\"errors\":[{\"error_code\":\"CORRELATION_NOT_FOUND_ERROR\"," +
            "\"description\":\"Unable to locate the requested correlation.\"}]}";

        [Fact]
        public void HandleResponse_New_TheLookup404IsTheHttpErrorNotAFailedResult()
        {
            // Review round 2 (#1): its meta is a non-null object, so it read as a
            // failed document. Also what GetProcessingResultAsync now throws.
            var ex = Assert.Throws<ApiException>(
                () => DocumentTransport.HandleResponse(404, CorrelationNotFoundEnvelope, null, "GetDocumentProcessingResultByCorrelationId"));

            Assert.Equal(404, ex.ErrorCode);
            Assert.Equal(CorrelationNotFoundEnvelope, ex.ErrorContent);
        }

        [Fact]
        public void HandleResponse_Guard_AFailedResultServedAs404StaysTheProcessingError()
        {
            // A cached processing failure is replayed with its own mapped status,
            // which can be 404: only the lookup's error code is the lookup failure.
            var ex = Assert.Throws<GeminaProcessingException>(
                () => DocumentTransport.HandleResponse(404, FailedResultBody, null, "GetDocumentProcessingResultByCorrelationId"));
            Assert.Equal(ResponseStatus.Failed, ex.Result.Status);
        }

        [Fact]
        public void HandleResponse_Guard_TheLookupErrorCodeWithAnotherStatusStaysTheProcessingError()
        {
            Assert.Throws<GeminaProcessingException>(
                () => DocumentTransport.HandleResponse(500, CorrelationNotFoundEnvelope, null, "GetDocumentProcessingResultByCorrelationId"));
        }

        [Fact]
        public void HandleResponse_Guard_TheKeyRejectionErrorCodeWithAnotherStatusStaysTheProcessingError()
        {
            // The key rejection is recognised by its 403 and its code together, as the lookup 404 is.
            const string accessDenied =
                "{\"status\":\"failed\",\"meta\":{\"externalId\":null,\"correlationId\":null,\"userId\":null}," +
                "\"data\":null,\"errors\":[{\"error_code\":\"ACCESS_DENIED_ERROR\",\"description\":\"Access Denied\"}]}";

            Assert.Throws<GeminaProcessingException>(
                () => DocumentTransport.HandleResponse(500, accessDenied, null, "GetDocumentProcessingResultByCorrelationId"));
        }

        // ---- Success-path parsing ----

        [Fact]
        public void HandleResponse_202WithInProcessBody_ReturnsParsedResult()
        {
            var result = DocumentTransport.HandleResponse(202, InProcessResultBody, null, "GetDocumentProcessingResultByCorrelationId");

            Assert.Equal(ResponseStatus.InProcess, result.Status);
            Assert.Equal(CorrelationId, result.Meta.CorrelationId.ToString());
        }

        [Fact]
        public void HandleResponse_200WithNullPurgeReason_ReadsItAsNull()
        {
            var result = DocumentTransport.HandleResponse(200, SuccessBodyWithNullPurgeReason, null, "GetDocumentProcessingResultByCorrelationId");

            Assert.Equal(ResponseStatus.Success, result.Status);
            var extraction = Assert.Single(result.Data.Extractions);
            Assert.Equal(ExtractionTypeModel.InvoiceHeaders, extraction.Meta.ExtractionType);
            Assert.Null(extraction.Meta.PurgeReason);
            Assert.True(extraction.Values.ContainsKey("totalAmount"));
        }

        [Fact]
        public void HandleResponse_200WithFailedBody_ReturnsResultForCallerTerminalHandling()
        {
            // Defensive contract note: failed-in-200 is handled by the polling
            // loop's terminal handling, so the transport just returns it.
            var result = DocumentTransport.HandleResponse(200, FailedResultBody, null, "GetDocumentProcessingResultByCorrelationId");
            Assert.Equal(ResponseStatus.Failed, result.Status);
        }

        [Fact]
        public void HandleResponse_200WithEmptyBody_ThrowsGeminaException()
        {
            Assert.Throws<GeminaException>(
                () => DocumentTransport.HandleResponse(200, "", null, "GetDocumentProcessingResultByCorrelationId"));
        }

        // ---- TryParseFailedResult edge cases ----

        [Theory]
        [InlineData(null)]
        [InlineData("")]
        [InlineData("Internal Server Error")]
        [InlineData("{\"detail\":[{\"msg\":\"invalid\"}]}")]
        [InlineData("{}")]
        public void TryParseFailedResult_NonFailedOrUnparseable_ReturnsNull(string content)
        {
            Assert.Null(DocumentTransport.TryParseFailedResult(content));
        }

        [Fact]
        public void TryParseFailedResult_FailedBody_ReturnsResult()
        {
            var result = DocumentTransport.TryParseFailedResult(FailedResultBody);

            Assert.NotNull(result);
            Assert.Equal(ResponseStatus.Failed, result.Status);
        }
    }
}
