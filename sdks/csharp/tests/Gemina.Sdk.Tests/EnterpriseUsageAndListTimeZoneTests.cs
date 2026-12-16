using System;
using System.Collections.Generic;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using Gemina.Sdk.Api;
using Gemina.Sdk.Client;
using Gemina.Sdk.Model;
using Xunit;
using Xunit.Abstractions;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// What spec 1.18.0 changed for callers, read and sent through a session-token GeminaClient
    /// against a loopback server: the usage summary's <c>dataRefreshedAt</c> (a UTC time the API
    /// sends with no offset), a transaction's exact <c>amountCentsDecimal</c>, and the
    /// <c>timezone</c> query parameter on the extractions list.
    /// </summary>
    public class EnterpriseUsageAndListTimeZoneTests
    {
        // A staging GET /api/v1/enterprise/me/usage body, as sent but for the contract id.
        private const string Usage =
            "{\"createdAt\":null,\"createdAtTimestamp\":null,\"contractId\":\"0f6d2a41-3b7e-4c58-9a10-5d2e8c7b4f13\"," +
            "\"periodStart\":\"2026-12-01T00:00:00\",\"periodEnd\":\"2027-01-01T00:00:00\",\"totalUsageCents\":10," +
            "\"lineItems\":[{\"createdAt\":null,\"createdAtTimestamp\":null,\"operationType\":\"header\"," +
            "\"modelType\":\"velox\",\"featureType\":\"basic\",\"units\":6,\"totalCostCents\":9," +
            "\"totalBeforeDiscountCents\":9,\"totalDiscountCents\":0},{\"createdAt\":null,\"createdAtTimestamp\":null," +
            "\"operationType\":\"index\",\"modelType\":\"invictus\",\"featureType\":\"basic\",\"units\":1," +
            "\"totalCostCents\":1,\"totalBeforeDiscountCents\":1,\"totalDiscountCents\":0}]," +
            "\"dataRefreshedAt\":\"2026-12-15T21:19:52.214325\"}";

        private const string RefreshedAtPair = "\"dataRefreshedAt\":\"2026-12-15T21:19:52.214325\"";

        // EnterpriseTransactionListOutDTO with every property of both models present.
        private const string Transactions =
            "{\"servedAt\":\"2026-12-15T21:20:03.118204\",\"servedAtTimestamp\":1797369603.118204," +
            "\"createdAt\":null,\"createdAtTimestamp\":null,\"count\":2,\"transactions\":[" +
            "{\"createdAt\":\"2026-12-15T09:14:07.552310\",\"createdAtTimestamp\":1797326047.55231," +
            "\"id\":\"6f0b2c1a-7d3e-4a5b-8c9d-0e1f2a3b4c5d\",\"amountCents\":2,\"amountCentsDecimal\":\"1.35\"," +
            "\"description\":\"Invoice headers (velox)\",\"discountCents\":0,\"discountPercent\":\"10.00\"," +
            "\"referenceId\":\"28677df7-033a-409f-8b70-1568ddd17ea0\",\"referenceExternalId\":\"po-1042\"," +
            "\"referenceFilename\":\"invoice-1042.pdf\"}," +
            "{\"createdAt\":\"2026-12-14T16:02:41.090417\",\"createdAtTimestamp\":1797264161.090417," +
            "\"id\":\"9a8b7c6d-5e4f-4321-a0b1-c2d3e4f5a6b7\",\"amountCents\":5,\"amountCentsDecimal\":null," +
            "\"description\":null,\"discountCents\":null,\"discountPercent\":null," +
            "\"referenceId\":null,\"referenceExternalId\":null,\"referenceFilename\":null}]}";

        // ExtractionsViewOutDTO for a list with nothing in it.
        private const string NoExtractions =
            "{\"servedAt\":\"2026-12-15T21:21:10.402716\",\"servedAtTimestamp\":1797369670.402716," +
            "\"createdAt\":null,\"createdAtTimestamp\":null,\"status\":\"success\"," +
            "\"meta\":{\"count\":0,\"skip\":0,\"limit\":100,\"sortField\":\"created_at\",\"sortMethod\":\"desc\",\"filters\":{}}," +
            "\"data\":{\"extractions\":[]},\"errors\":[]}";

        private readonly ITestOutputHelper _output;

        public EnterpriseUsageAndListTimeZoneTests(ITestOutputHelper output)
        {
            _output = output;
        }

        /// <summary>
        /// The two ways to get the Enterprise group, which GeminaClient has no accessor for: built
        /// on the client's Configuration as a caller would, and that with the contract resolver the
        /// facade gives the groups it builds.
        /// </summary>
        public static TheoryData<bool> EnterpriseGroups => new TheoryData<bool> { false, true };

        [Theory]
        [MemberData(nameof(EnterpriseGroups))]
        public async Task TheUsageSummaryReadsTheRefreshTimeAsSentAndNullWhenAbsent(bool withFacadeSettings)
        {
            var withNull = Usage.Replace(RefreshedAtPair, "\"dataRefreshedAt\":null");
            var withoutKey = Usage.Replace("," + RefreshedAtPair, "");
            Assert.Contains("\"dataRefreshedAt\":null", withNull);
            Assert.DoesNotContain("dataRefreshedAt", withoutKey);

            var sent = await ServeAsync(Usage, baseUrl => Enterprise(baseUrl, withFacadeSettings).GetMyUsageAsync());

            Assert.Equal("GET", sent.Method);
            Assert.Equal("/api/v1/enterprise/me/usage", sent.Path);
            Assert.Empty(sent.Query);

            // Read as the wall-clock time on the wire. Json.NET finds no offset in the text, so the
            // Kind is Unspecified, not Utc: the value is the same in every machine time zone, and
            // the SDK does not mark it as the UTC time it is. Compared by ticks and Kind, with no
            // conversion, so the machine's zone has no part in the assertion.
            _output.WriteLine("machine time zone: {0} ({1})", TimeZoneInfo.Local.Id, TimeZoneInfo.Local.BaseUtcOffset);
            var refreshedAt = Assert.NotNull(sent.Result.DataRefreshedAt);
            _output.WriteLine("dataRefreshedAt: {0:o} Kind={1}", refreshedAt, refreshedAt.Kind);
            Assert.Equal(new DateTime(2026, 12, 15, 21, 19, 52).AddTicks(2143250).Ticks, refreshedAt.Ticks);
            Assert.Equal("2026-12-15T21:19:52.2143250", refreshedAt.ToString("o"));
            Assert.Equal(DateTimeKind.Unspecified, refreshedAt.Kind);
            Assert.Equal(10, sent.Result.TotalUsageCents);
            Assert.Equal(2, sent.Result.LineItems.Count);
            Assert.Equal(OperationType.Header, sent.Result.LineItems[0].OperationType);
            Assert.Equal(OperationType.Index, sent.Result.LineItems[1].OperationType);

            var nullTime = await ServeAsync(withNull, baseUrl => Enterprise(baseUrl, withFacadeSettings).GetMyUsageAsync());
            Assert.Null(nullTime.Result.DataRefreshedAt);
            Assert.Equal(10, nullTime.Result.TotalUsageCents);

            // An API from before 1.18.0 does not send the key.
            var noKey = await ServeAsync(withoutKey, baseUrl => Enterprise(baseUrl, withFacadeSettings).GetMyUsageAsync());
            Assert.Null(noKey.Result.DataRefreshedAt);
            Assert.Equal(10, noKey.Result.TotalUsageCents);
            Assert.Equal(2, noKey.Result.LineItems.Count);
        }

        [Fact]
        public async Task ATransactionKeepsItsExactAmountAsTheStringSent()
        {
            var sent = await ServeAsync(Transactions, baseUrl => Enterprise(baseUrl, true).GetMyTransactionsAsync());

            Assert.Equal("GET", sent.Method);
            Assert.Equal("/api/v1/enterprise/me/transactions", sent.Path);
            Assert.Equal(2, sent.Result.Count);
            Assert.Equal(2, sent.Result.Transactions.Count);

            var exact = sent.Result.Transactions[0];
            Assert.Equal("1.35", exact.AmountCentsDecimal);
            Assert.Equal(2, exact.AmountCents);

            var roundedOnly = sent.Result.Transactions[1];
            Assert.Null(roundedOnly.AmountCentsDecimal);
            Assert.Equal(5, roundedOnly.AmountCents);
        }

        [Fact]
        public async Task TheExtractionsListSendsTheTimeZoneUnderItsOwnName()
        {
            var sent = await ServeAsync(NoExtractions, baseUrl =>
                GeminaClient.WithSessionToken("account-login-jwt", baseUrl).Documents.FindDocumentExtractionsByUserAsync(
                    fromDate: new DateTime(2026, 12, 1),
                    toDate: new DateTime(2026, 12, 15),
                    timezone: "Asia/Jerusalem",
                    sortField: "created_at"));

            Assert.Equal("GET", sent.Method);
            Assert.Equal("/api/v1/documents/extractions/user", sent.Path);
            Assert.Equal("Asia/Jerusalem", Assert.Single(sent.Query["timezone"]));
            Assert.Equal("created_at", Assert.Single(sent.Query["sort_field"]));
            Assert.Equal(4, sent.Query.Count);
            Assert.Empty(sent.Result.Data.Extractions);
            // The two days. The generated client formats every DateTime with "o", so a day goes
            // out as its midnight, not as YYYY-MM-DD. The API reads a midnight as that day, and
            // refuses a time of day such as 09:30 with a 422: pass dates with no time part.
            Assert.Equal(
                new[] { "2026-12-01T00:00:00.0000000", "2026-12-15T00:00:00.0000000" },
                new[] { Assert.Single(sent.Query["from_date"]), Assert.Single(sent.Query["to_date"]) });
        }

        private static EnterpriseApi Enterprise(string baseUrl, bool withFacadeSettings)
        {
            var client = GeminaClient.WithSessionToken("account-login-jwt", baseUrl);
            var enterprise = new EnterpriseApi(client.Configuration);
            if (withFacadeSettings)
            {
                // What UnknownEnumValues.Tolerate does for the facade's own groups. It can't take
                // this one: EnterpriseApi is not declared an IGeneratedApiClients.
                ((ApiClient)enterprise.Client).SerializerSettings.ContractResolver = UnknownEnumValues.NewContractResolver();
                ((ApiClient)enterprise.AsynchronousClient).SerializerSettings.ContractResolver = UnknownEnumValues.NewContractResolver();
            }
            return enterprise;
        }

        /// <summary>One request as the server received it, and what the call made of the answer.</summary>
        private sealed class Exchange<T>
        {
            public string Method;
            public string Path;
            /// <summary>The query's values by name, percent-decoded, in the order sent.</summary>
            public Dictionary<string, List<string>> Query;
            public T Result;
        }

        /// <summary>Answers one request with a 200 JSON <paramref name="body"/> and records the request.</summary>
        private static async Task<Exchange<T>> ServeAsync<T>(string body, Func<string, Task<T>> call)
        {
            var prefix = $"http://127.0.0.1:{JsonResponseServer.GetFreePort()}/";
            var exchange = new Exchange<T>();
            using (var http = new HttpListener())
            {
                http.Prefixes.Add(prefix);
                http.Start();
                var server = Task.Run(async () =>
                {
                    var context = await http.GetContextAsync().ConfigureAwait(false);
                    exchange.Method = context.Request.HttpMethod;
                    exchange.Path = context.Request.Url.AbsolutePath;
                    exchange.Query = ParseQuery(context.Request.RawUrl);
                    context.Response.StatusCode = 200;
                    context.Response.ContentType = "application/json";
                    var payload = Encoding.UTF8.GetBytes(body);
                    await context.Response.OutputStream.WriteAsync(payload, 0, payload.Length).ConfigureAwait(false);
                    context.Response.Close();
                });

                exchange.Result = await call(prefix.TrimEnd('/')).ConfigureAwait(false);
                await server.ConfigureAwait(false);
            }
            return exchange;
        }

        /// <summary>Splits the raw request target's query by hand, so each value stays under the name it was sent with.</summary>
        private static Dictionary<string, List<string>> ParseQuery(string rawUrl)
        {
            var query = new Dictionary<string, List<string>>();
            var mark = rawUrl.IndexOf('?');
            if (mark < 0 || mark == rawUrl.Length - 1)
            {
                return query;
            }
            foreach (var pair in rawUrl.Substring(mark + 1).Split('&'))
            {
                var equals = pair.IndexOf('=');
                var name = Decode(equals < 0 ? pair : pair.Substring(0, equals));
                var value = equals < 0 ? "" : Decode(pair.Substring(equals + 1));
                if (!query.TryGetValue(name, out var values))
                {
                    query[name] = values = new List<string>();
                }
                values.Add(value);
            }
            return query;
        }

        private static string Decode(string text) => Uri.UnescapeDataString(text.Replace('+', ' '));
    }
}
