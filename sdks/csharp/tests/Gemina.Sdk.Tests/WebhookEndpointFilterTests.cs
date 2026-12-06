using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using Gemina.Sdk.Model;
using Newtonsoft.Json.Linq;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// An endpoint create with a filter puts scope, apiKeyIds and includeConnectedApps on the
    /// wire under those names, through the webhooks group GeminaClient gives you.
    /// </summary>
    public class WebhookEndpointFilterTests
    {
        private const string KeyId = "0d3c1e52-58f1-4c0c-a7de-0d0a3a1b2c3d";

        private const string Created = "{\"id\":\"5f2b7c1e-2b6b-4f0e-9a1c-3d4e5f6a7b8c\"," +
            "\"url\":\"https://example.com/gemina/webhook\",\"enabled\":true,\"notBefore\":\"2026-12-04T10:00:00Z\"," +
            "\"secret\":\"whsec_test\",\"scope\":\"selected\",\"apiKeyIds\":[\"" + KeyId + "\"]," +
            "\"includeConnectedApps\":true,\"disabledReason\":null}";

        [Fact]
        public async Task AnEndpointCreateWithAFilterSendsTheThreeFieldsByTheirNames()
        {
            var prefix = $"http://127.0.0.1:{JsonResponseServer.GetFreePort()}/";
            string method = null, path = null, body = null;
            CreatedWebhookEndpointOutDTO created;
            using (var http = new HttpListener())
            {
                http.Prefixes.Add(prefix);
                http.Start();
                var server = Task.Run(async () =>
                {
                    var context = await http.GetContextAsync().ConfigureAwait(false);
                    method = context.Request.HttpMethod;
                    path = context.Request.Url.AbsolutePath;
                    using (var reader = new StreamReader(context.Request.InputStream, Encoding.UTF8))
                    {
                        body = await reader.ReadToEndAsync().ConfigureAwait(false);
                    }
                    context.Response.StatusCode = 201;
                    context.Response.ContentType = "application/json";
                    var payload = Encoding.UTF8.GetBytes(Created);
                    await context.Response.OutputStream.WriteAsync(payload, 0, payload.Length).ConfigureAwait(false);
                    context.Response.Close();
                });

                var client = GeminaClient.WithSessionToken("account-login-jwt", prefix.TrimEnd('/'));
                created = await client.Webhooks.CreateWebhookEndpointAsync(new WebhookEndpointCreateInDTO(
                    url: "https://example.com/gemina/webhook",
                    scope: WebhookEndpointCreateInDTO.ScopeEnum.Selected,
                    apiKeyIds: new List<Guid> { Guid.Parse(KeyId) },
                    includeConnectedApps: true));
                await server.ConfigureAwait(false);
            }

            Assert.Equal("POST", method);
            Assert.Equal("/api/v1/webhooks/endpoints", path);
            var sent = JObject.Parse(body);
            Assert.Equal("selected", (string)sent["scope"]);
            Assert.Equal(new[] { KeyId }, sent["apiKeyIds"].ToObject<string[]>());
            Assert.True((bool)sent["includeConnectedApps"]);
            Assert.Equal("https://example.com/gemina/webhook", (string)sent["url"]);

            Assert.Equal(CreatedWebhookEndpointOutDTO.ScopeEnum.Selected, created.Scope);
            Assert.Equal(Guid.Parse(KeyId), Assert.Single(created.ApiKeyIds));
            Assert.True(created.IncludeConnectedApps);
            Assert.Equal("whsec_test", created.Secret);
        }
    }
}
