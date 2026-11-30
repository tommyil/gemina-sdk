using System;
using System.Threading.Tasks;
using Gemina.Sdk.Api;
using Gemina.Sdk.Client;
using Gemina.Sdk.Model;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// An extraction's <c>purgeReason</c>: the API always sends the key, and it is null until the
    /// extraction's content is purged. Both extraction meta models type it
    /// <c>PurgeReasonModel?</c> (the <c>optional_nullable_enum_refs</c> transform in
    /// tools/generate.py), so a finished result reads, and writes back, with a null there.
    /// </summary>
    public class ExtractionPurgeReasonTests
    {
        private const string CorrelationId = "aacc54d2-1bee-4114-8c80-92cb5148a098";

        private const string ExtractionMeta =
            "{\"extractionType\":\"invoice_headers\",\"modelType\":\"velox\",\"thinking\":false," +
            "\"correction\":false,\"evaluation\":false,\"includeCoordinates\":true," +
            "\"processorClass\":\"InvoiceHeaderAnalysisProcessor\"," +
            "\"purgeAt\":\"2026-08-03T17:20:13.180624\",\"purgedAt\":null,\"purgeReason\":null}";

        // The document view's meta: the same fields plus its own required ones.
        private const string ExtractionViewMeta =
            "{\"extractionType\":\"invoice_headers\",\"modelType\":\"velox\",\"thinking\":false," +
            "\"correction\":false,\"evaluation\":false,\"includeCoordinates\":true," +
            "\"processorClass\":\"InvoiceHeaderAnalysisProcessor\",\"processingStatus\":\"success\"," +
            "\"createdAt\":\"2026-08-02T17:20:13.180624\"," +
            "\"purgeAt\":\"2026-08-03T17:20:13.180624\",\"purgedAt\":null,\"purgeReason\":null}";

        // A finished poll body as the API sends it.
        private const string FinishedResult =
            "{\"status\":\"success\"," +
            "\"meta\":{\"correlationId\":\"" + CorrelationId + "\",\"documentId\":\"28677df7-033a-409f-8b70-1568ddd17ea0\"}," +
            "\"data\":{\"extractions\":[{\"status\":\"success\",\"meta\":" + ExtractionMeta + "," +
            "\"values\":{\"totalAmount\":{\"value\":1572.0,\"coordinates\":null,\"confidence\":null}},\"errors\":[]}]}," +
            "\"errors\":[]}";

        /// <summary>The two readers: the generated ApiClient's, and the helpers' (polling, webhooks).</summary>
        public static TheoryData<string> Readers => new TheoryData<string> { "generated", "helpers" };

        private static JsonSerializerSettings SettingsOf(string reader) =>
            reader == "generated" ? new ApiClient("http://localhost").SerializerSettings : DocumentTransport.SerializerSettings;

        // ---- The generated poll ----

        [Fact]
        public async Task TheDocumentsGroupReturnsAFinishedResult()
        {
            var result = await JsonResponseServer.ServeAsync(FinishedResult, baseUrl =>
                GeminaClient.WithSessionToken("account-login-jwt", baseUrl).Documents
                    .GetDocumentProcessingResultByCorrelationIdAsync(Guid.Parse(CorrelationId)));

            AssertFinished(result);
        }

        [Fact]
        public async Task APlainGeneratedDocumentApiReturnsAFinishedResult()
        {
            // Sync, and with none of the facade's settings: the generator's own client.
            var result = await JsonResponseServer.ServeAsync(FinishedResult, baseUrl =>
                Task.FromResult(
                    new DocumentApi(new Configuration { BasePath = baseUrl })
                        .GetDocumentProcessingResultByCorrelationId(Guid.Parse(CorrelationId))));

            AssertFinished(result);
        }

        private static void AssertFinished(DocumentProcessingResultOutDTO result)
        {
            Assert.NotNull(result);
            Assert.Equal(ResponseStatus.Success, result.Status);
            var extraction = Assert.Single(result.Data.Extractions);
            Assert.Null(extraction.Meta.PurgeReason);
            Assert.Equal(1572.0, (double)((JObject)extraction.Values["totalAmount"])["value"]);
        }

        // ---- Both models, both readers: null, a value, a missing key ----

        [Theory]
        [MemberData(nameof(Readers))]
        public void ExtractionMetaReadsNullAsNull(string reader) =>
            Assert.Null(Read<ExtractionMetaOutDTO>(ExtractionMeta, reader).PurgeReason);

        [Theory]
        [MemberData(nameof(Readers))]
        public void ExtractionViewMetaReadsNullAsNull(string reader) =>
            Assert.Null(Read<ExtractionViewMetaOutDTO>(ExtractionViewMeta, reader).PurgeReason);

        // Guard: a value already read (and wrote back) correctly before 0.18.0; it must stay so.
        [Theory]
        [MemberData(nameof(Readers))]
        public void ExtractionMetaReadsAValue(string reader) =>
            Assert.Equal(
                PurgeReasonModel.RetentionExpired,
                Read<ExtractionMetaOutDTO>(WithPurgeReason(ExtractionMeta, "retention_expired"), reader).PurgeReason);

        // Guard: a value already read (and wrote back) correctly before 0.18.0; it must stay so.
        [Theory]
        [MemberData(nameof(Readers))]
        public void ExtractionViewMetaReadsAValue(string reader) =>
            Assert.Equal(
                PurgeReasonModel.RetentionExpired,
                Read<ExtractionViewMetaOutDTO>(WithPurgeReason(ExtractionViewMeta, "retention_expired"), reader).PurgeReason);

        // The key is no longer required: a body without it reads the same as an explicit null
        // (config/README.md). The API always sends it.
        [Theory]
        [MemberData(nameof(Readers))]
        public void ExtractionMetaReadsAMissingKeyAsNull(string reader) =>
            Assert.Null(Read<ExtractionMetaOutDTO>(WithoutPurgeReason(ExtractionMeta), reader).PurgeReason);

        [Theory]
        [MemberData(nameof(Readers))]
        public void ExtractionViewMetaReadsAMissingKeyAsNull(string reader) =>
            Assert.Null(Read<ExtractionViewMetaOutDTO>(WithoutPurgeReason(ExtractionViewMeta), reader).PurgeReason);

        // ---- Writing back: null stays null, a value stays its wire string ----

        [Theory]
        [MemberData(nameof(Readers))]
        public void ExtractionMetaWritesNullAsNull(string reader)
        {
            var meta = Read<ExtractionMetaOutDTO>(ExtractionMeta, reader);
            AssertWrittenPurgeReason(JTokenType.Null, null, meta.ToJson());
            AssertWrittenPurgeReason(JTokenType.Null, null, JsonConvert.SerializeObject(meta, SettingsOf(reader)));
        }

        [Theory]
        [MemberData(nameof(Readers))]
        public void ExtractionViewMetaWritesNullAsNull(string reader)
        {
            var meta = Read<ExtractionViewMetaOutDTO>(ExtractionViewMeta, reader);
            AssertWrittenPurgeReason(JTokenType.Null, null, meta.ToJson());
            AssertWrittenPurgeReason(JTokenType.Null, null, JsonConvert.SerializeObject(meta, SettingsOf(reader)));
        }

        // Guard: a value already read (and wrote back) correctly before 0.18.0; it must stay so.
        [Theory]
        [MemberData(nameof(Readers))]
        public void BothModelsWriteAValueAsItsWireString(string reader)
        {
            var meta = Read<ExtractionMetaOutDTO>(WithPurgeReason(ExtractionMeta, "user_deleted"), reader);
            var view = Read<ExtractionViewMetaOutDTO>(WithPurgeReason(ExtractionViewMeta, "user_deleted"), reader);
            AssertWrittenPurgeReason(JTokenType.String, "user_deleted", JsonConvert.SerializeObject(meta, SettingsOf(reader)));
            AssertWrittenPurgeReason(JTokenType.String, "user_deleted", JsonConvert.SerializeObject(view, SettingsOf(reader)));
        }

        private static T Read<T>(string json, string reader)
        {
            var model = JsonConvert.DeserializeObject<T>(json, SettingsOf(reader));
            Assert.NotNull(model);
            return model;
        }

        private static string WithPurgeReason(string json, string value)
        {
            var meta = JObject.Parse(json);
            meta["purgeReason"] = value;
            return meta.ToString(Formatting.None);
        }

        private static string WithoutPurgeReason(string json)
        {
            var meta = JObject.Parse(json);
            Assert.True(meta.Remove("purgeReason"));
            return meta.ToString(Formatting.None);
        }

        private static void AssertWrittenPurgeReason(JTokenType type, string value, string written)
        {
            var token = JObject.Parse(written)["purgeReason"];
            Assert.NotNull(token);
            Assert.Equal(type, token.Type);
            Assert.Equal(value, (string)token);
        }
    }
}
