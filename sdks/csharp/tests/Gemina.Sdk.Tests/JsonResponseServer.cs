using System;
using System.Net;
using System.Text;
using System.Threading.Tasks;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// A loopback HTTP server that answers exactly one request with a 200 JSON body, for reading
    /// a crafted response through the real generated and helper HTTP stacks.
    /// </summary>
    internal static class JsonResponseServer
    {
        /// <summary>A loopback port that was free a moment ago, for an <see cref="HttpListener"/> prefix.</summary>
        internal static int GetFreePort()
        {
            var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var port = ((IPEndPoint)listener.LocalEndpoint).Port;
            listener.Stop();
            return port;
        }

        /// <summary>Runs <paramref name="call"/> against the server's base URL (no trailing slash).</summary>
        internal static async Task<T> ServeAsync<T>(string body, Func<string, Task<T>> call)
        {
            var prefix = $"http://127.0.0.1:{GetFreePort()}/";
            using (var http = new HttpListener())
            {
                http.Prefixes.Add(prefix);
                http.Start();
                var server = Task.Run(async () =>
                {
                    var context = await http.GetContextAsync().ConfigureAwait(false);
                    context.Response.StatusCode = 200;
                    context.Response.ContentType = "application/json";
                    var payload = Encoding.UTF8.GetBytes(body);
                    await context.Response.OutputStream.WriteAsync(payload, 0, payload.Length).ConfigureAwait(false);
                    context.Response.Close();
                });
                var result = await call(prefix.TrimEnd('/')).ConfigureAwait(false);
                await server.ConfigureAwait(false);
                return result;
            }
        }
    }
}
