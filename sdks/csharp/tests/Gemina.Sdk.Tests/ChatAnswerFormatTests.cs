using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using Gemina.Sdk.Model;
using Newtonsoft.Json.Linq;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// What spec 1.19.0 changed for callers, sent and read through a GeminaClient against a
    /// loopback server: <c>answerFormat</c> on the chat query, on its answer and on each
    /// transcript message. The ids and the text are made up.
    /// </summary>
    public class ChatAnswerFormatTests
    {
        private const string SessionId = "5b0c7d1e-3f2a-4c69-9d18-7a6e4b2c1f03";

        private const string MarkdownTable = "| Vendor | Total |\n| --- | --- |\n| Northwind Paper | 1,240.00 |";

        // A ChatQueryOutDTO body with every property, answered in markdown.
        private const string MarkdownAnswer =
            "{\"createdAt\":null,\"createdAtTimestamp\":null,\"servedAt\":\"2026-12-18T07:40:12.305118\"," +
            "\"servedAtTimestamp\":1797579612.305118," +
            "\"answer\":\"| Vendor | Total |\\n| --- | --- |\\n| Northwind Paper | 1,240.00 |\"," +
            "\"answerFormat\":\"markdown\",\"confident\":true," +
            "\"citations\":[\"7f3a2b10-5c4d-4e6f-8a9b-0c1d2e3f4a5b\"],\"intent\":\"aggregation\"," +
            "\"sessionId\":\"" + SessionId + "\"}";

        private const string FormatPair = "\"answerFormat\":\"markdown\"";

        // A ChatTranscriptOutDTO body: a user message, a markdown answer, a plain answer, and an
        // answer stored before API 1.19.0, which has no key.
        private const string Transcript =
            "{\"createdAt\":null,\"createdAtTimestamp\":null,\"servedAt\":\"2026-12-18T07:41:03.118204\"," +
            "\"servedAtTimestamp\":1797579663.118204,\"session\":{\"createdAt\":\"2026-12-18T07:39:58.120044\"," +
            "\"createdAtTimestamp\":1797579598.120044,\"id\":\"" + SessionId + "\",\"title\":\"Spend by vendor\"," +
            "\"endUserId\":null,\"turnCount\":3,\"lastActivityAt\":\"2026-12-18T07:40:12.301907\",\"resumable\":true," +
            "\"purgeAt\":\"2027-03-18T07:39:58.120044\",\"purgedAt\":null,\"purgeReason\":null},\"count\":4," +
            "\"messages\":[" +
            "{\"createdAt\":\"2026-12-18T07:40:12.301907\",\"createdAtTimestamp\":1797579612.301907,\"role\":\"user\"," +
            "\"content\":\"Total by vendor?\",\"turnIndex\":0,\"confident\":null,\"citations\":null,\"intent\":null," +
            "\"answerFormat\":null}," +
            "{\"createdAt\":\"2026-12-18T07:40:12.301907\",\"createdAtTimestamp\":1797579612.301907,\"role\":\"assistant\"," +
            "\"content\":\"**Northwind Paper**: 1,240.00\",\"turnIndex\":0,\"confident\":true,\"citations\":[]," +
            "\"intent\":\"aggregation\",\"answerFormat\":\"markdown\"}," +
            "{\"createdAt\":\"2026-12-18T07:40:12.301907\",\"createdAtTimestamp\":1797579612.301907,\"role\":\"assistant\"," +
            "\"content\":\"Item A*B_2 costs 12.50\",\"turnIndex\":1,\"confident\":true,\"citations\":[]," +
            "\"intent\":\"aggregation\",\"answerFormat\":\"plain\"}," +
            "{\"createdAt\":\"2026-12-18T07:40:12.301907\",\"createdAtTimestamp\":1797579612.301907,\"role\":\"assistant\"," +
            "\"content\":\"Two invoices.\",\"turnIndex\":2,\"confident\":true,\"citations\":[]," +
            "\"intent\":\"aggregation\"}]}";

        [Fact]
        public async Task AQueryThatAsksForMarkdownSendsAnswerFormatAndTheAnswerSaysItsFormat()
        {
            var sent = await ServeAsync(new[] { MarkdownAnswer }, client => client.Chat.ChatQueryAsync(new ChatQueryInDTO(
                message: "Total by vendor?",
                answerFormat: ChatQueryInDTO.AnswerFormatEnum.Markdown)));

            var request = Assert.Single(sent.Requests);
            Assert.Equal("POST", request.Method);
            Assert.Equal("/api/v1/chat/query", request.Path);
            Assert.Equal("test-api-key", request.ApiKey);
            Assert.Contains("\"answerFormat\":\"markdown\"", request.Body);
            // The two nullable fields are written as nulls when they are not set, as before this spec.
            AssertBody(
                "{\"answerFormat\":\"markdown\",\"endUserId\":null,\"message\":\"Total by vendor?\",\"sessionId\":null}",
                request.Body);

            Assert.Equal("markdown", sent.Result.AnswerFormat);
            Assert.Equal(MarkdownTable, sent.Result.Answer);
            Assert.Equal(Guid.Parse(SessionId), sent.Result.SessionId);
        }

        [Fact]
        public async Task AQueryBuiltWithoutAnswerFormatSendsPlain()
        {
            var sent = await ServeAsync(
                new[] { MarkdownAnswer.Replace(FormatPair, "\"answerFormat\":\"plain\"") },
                client => client.Chat.ChatQueryAsync(new ChatQueryInDTO(message: "Total by vendor?")));

            // The constructor's default is Plain, and it is written like a value the caller set:
            // every chat query carries the key, so the API must know it (1.19.0 or later).
            AssertBody(
                "{\"answerFormat\":\"plain\",\"endUserId\":null,\"message\":\"Total by vendor?\",\"sessionId\":null}",
                Assert.Single(sent.Requests).Body);
            Assert.Equal("plain", sent.Result.AnswerFormat);
        }

        [Fact]
        public async Task TheAnswerFormatIsReadAsTheStringSentAndAsNullWithoutTheKey()
        {
            var later = MarkdownAnswer.Replace(FormatPair, "\"answerFormat\":\"html\"");
            var older = MarkdownAnswer.Replace(FormatPair + ",", ""); // an API older than 1.19.0
            Assert.Contains("\"answerFormat\":\"html\"", later);
            Assert.DoesNotContain("answerFormat", older);

            var sent = await ServeAsync(new[] { later, older }, async client => new[]
            {
                await client.Chat.ChatQueryAsync(new ChatQueryInDTO(message: "Total by vendor?")),
                await client.Chat.ChatQueryAsync(new ChatQueryInDTO(message: "Total by vendor?")),
            });

            Assert.Equal(2, sent.Requests.Count);
            // A plain string on purpose: not an enum, so a value added later is kept.
            Assert.Equal("html", sent.Result[0].AnswerFormat);
            Assert.Equal(MarkdownTable, sent.Result[0].Answer);
            // Json.NET reads through the model's parameterless constructor, so the spec's default
            // is not filled in: an answer without the key has a null format, and it is plain.
            Assert.Null(sent.Result[1].AnswerFormat);
            Assert.Equal(MarkdownTable, sent.Result[1].Answer);
        }

        [Fact]
        public async Task ATranscriptReadsEachMessageFormatMarkdownPlainNullAndAMissingKey()
        {
            var sent = await ServeAsync(
                new[] { Transcript },
                client => client.Chat.GetChatSessionAsync(Guid.Parse(SessionId)));

            var request = Assert.Single(sent.Requests);
            Assert.Equal("GET", request.Method);
            Assert.Equal("/api/v1/chat/sessions/" + SessionId, request.Path);
            Assert.Equal(
                new[] { "user/0/", "assistant/0/markdown", "assistant/1/plain", "assistant/2/" },
                sent.Result.Messages.Select(msg => $"{msg.Role}/{msg.TurnIndex}/{msg.AnswerFormat}").ToArray());
            Assert.Null(sent.Result.Messages[0].AnswerFormat);
            Assert.Null(sent.Result.Messages[3].AnswerFormat);
            Assert.Equal("Item A*B_2 costs 12.50", sent.Result.Messages[2].Content);
            Assert.Equal(4, sent.Result.Count);
        }

        [Fact]
        public async Task TheConversationHelperDoesNotSetAnswerFormatSoItsTurnsSendPlain()
        {
            var plain = MarkdownAnswer.Replace(FormatPair, "\"answerFormat\":\"plain\"");
            GeminaChatConversation chat = null;

            var sent = await ServeAsync(new[] { plain, plain }, async client =>
            {
                chat = client.Conversation("eu-1");
                var first = await chat.SendAsync("Total by vendor?");
                await chat.SendAsync("And the largest invoice?");
                return first;
            });

            Assert.Equal(new[] { "POST /api/v1/chat/query", "POST /api/v1/chat/query" },
                sent.Requests.Select(request => $"{request.Method} {request.Path}").ToArray());
            AssertBody(
                "{\"answerFormat\":\"plain\",\"endUserId\":\"eu-1\",\"message\":\"Total by vendor?\",\"sessionId\":null}",
                sent.Requests[0].Body);
            AssertBody(
                "{\"answerFormat\":\"plain\",\"endUserId\":\"eu-1\",\"message\":\"And the largest invoice?\"," +
                "\"sessionId\":\"" + SessionId + "\"}",
                sent.Requests[1].Body);
            Assert.Equal("plain", sent.Result.AnswerFormat);
            Assert.Equal(Guid.Parse(SessionId), chat.SessionId);
        }

        [Fact]
        public void APositionalConstructionWrittenForTheOldParameterOrderStillCompilesAndThrows()
        {
            // Before this spec the constructor was (endUserId, message, sessionId), so this built a
            // query with no end user. answerFormat is now first: the null lands on it, the text on
            // endUserId, and message is left out.
            Assert.Throws<ArgumentNullException>(() => new ChatQueryInDTO(null, "Total by vendor?"));

            var named = new ChatQueryInDTO(endUserId: null, message: "Total by vendor?");
            Assert.Equal("Total by vendor?", named.Message);
            Assert.Null(named.EndUserId);
            Assert.Equal(ChatQueryInDTO.AnswerFormatEnum.Plain, named.AnswerFormat);
        }

        /// <summary>Compares the whole JSON object sent, key for key, whatever the order.</summary>
        private static void AssertBody(string expected, string actual)
        {
            Assert.True(
                JToken.DeepEquals(JObject.Parse(expected), JObject.Parse(actual)),
                $"expected {expected} but the request body was {actual}");
        }

        /// <summary>One request as the server received it.</summary>
        private sealed class Request
        {
            public string Method;
            public string Path;
            public string ApiKey;
            public string Body;
        }

        /// <summary>The requests the server received, in order, and what the call made of the answers.</summary>
        private sealed class Exchange<T>
        {
            public List<Request> Requests = new List<Request>();
            public T Result;
        }

        /// <summary>
        /// Answers one request per body, in order, with a 200 JSON response, and records each
        /// request. <paramref name="call"/> gets an API-key client on the server's base URL.
        /// </summary>
        private static async Task<Exchange<T>> ServeAsync<T>(string[] bodies, Func<GeminaClient, Task<T>> call)
        {
            var prefix = $"http://127.0.0.1:{JsonResponseServer.GetFreePort()}/";
            var exchange = new Exchange<T>();
            using (var http = new HttpListener())
            {
                http.Prefixes.Add(prefix);
                http.Start();
                var server = Task.Run(async () =>
                {
                    foreach (var body in bodies)
                    {
                        var context = await http.GetContextAsync().ConfigureAwait(false);
                        var request = new Request
                        {
                            Method = context.Request.HttpMethod,
                            Path = context.Request.Url.AbsolutePath,
                            ApiKey = context.Request.Headers["X-API-Key"],
                        };
                        using (var reader = new StreamReader(context.Request.InputStream, Encoding.UTF8))
                        {
                            request.Body = await reader.ReadToEndAsync().ConfigureAwait(false);
                        }
                        exchange.Requests.Add(request);
                        context.Response.StatusCode = 200;
                        context.Response.ContentType = "application/json";
                        var payload = Encoding.UTF8.GetBytes(body);
                        await context.Response.OutputStream.WriteAsync(payload, 0, payload.Length).ConfigureAwait(false);
                        context.Response.Close();
                    }
                });

                exchange.Result = await call(new GeminaClient("test-api-key", prefix.TrimEnd('/'))).ConfigureAwait(false);
                await server.ConfigureAwait(false);
            }
            return exchange;
        }
    }
}
