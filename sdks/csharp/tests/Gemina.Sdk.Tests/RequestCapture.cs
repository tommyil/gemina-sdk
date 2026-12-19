using System;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Threading.Tasks;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>One request as the capture server received it.</summary>
    internal class CapturedRequest
    {
        public string Method;
        public string Path;
        /// <summary>The query's values by name, percent-decoded.</summary>
        public NameValueCollection Query;
        public NameValueCollection RequestHeaders;
        /// <summary>The request body exactly as sent.</summary>
        public byte[] BodyBytes;
        /// <summary><see cref="BodyBytes"/> read as UTF-8, for text bodies such as a JSON body.</summary>
        public string Body;
    }

    /// <summary>One scripted response of the capture server.</summary>
    internal sealed class Reply
    {
        public Reply(int status, string body = "{}", IDictionary<string, string> headers = null)
        {
            Status = status;
            Body = body;
            Headers = headers;
        }

        public int Status { get; }
        public string Body { get; }
        public IDictionary<string, string> Headers { get; }
    }

    /// <summary>
    /// A loopback HTTP server that records every request a call sends through the real
    /// generated and helper HTTP stacks, and answers each from a script.
    /// </summary>
    internal static class RequestCapture
    {
        /// <summary>The answer to a request beyond the scripted replies: recorded, and refused.</summary>
        private static readonly Reply UnexpectedRequestReply = new Reply(500, "{\"detail\":\"unexpected request\"}");

        /// <summary>
        /// Runs <paramref name="call"/> against a loopback server (its base URL, no trailing
        /// slash) and captures every request that arrives until the call finishes. The
        /// requests are answered with <paramref name="replies"/> in order; any request beyond
        /// them is still recorded and answered with a 500, so the call never waits on an
        /// unanswered request and the count check below sees it. The call's exceptions
        /// propagate, and the capture fails unless exactly <c>replies.Length</c> requests
        /// arrived: a call that sends fewer fails here too, because the server stops waiting
        /// when the call finishes.
        /// </summary>
        /// <typeparam name="TRequest">
        /// The record each request is captured into: <see cref="CapturedRequest"/>, or a test
        /// class's own subclass with fields it fills in afterwards.
        /// </typeparam>
        internal static async Task<List<TRequest>> CaptureRequestsAsync<TRequest>(Func<string, Task> call, params Reply[] replies)
            where TRequest : CapturedRequest, new()
        {
            var port = JsonResponseServer.GetFreePort();
            var prefix = $"http://127.0.0.1:{port}/";
            using (var listener = new HttpListener())
            {
                listener.Prefixes.Add(prefix);
                listener.Start();

                var captures = new List<TRequest>();
                // On the thread pool, so a call that blocks on a synchronous API still gets its answer.
                var invocation = Task.Run(() => call(prefix.TrimEnd('/')));
                var nextRequest = listener.GetContextAsync();
                while (true)
                {
                    await Task.WhenAny(nextRequest, invocation).ConfigureAwait(false);
                    if (!nextRequest.IsCompleted)
                    {
                        break; // the call has finished, and no request is waiting
                    }

                    var ctx = await nextRequest.ConfigureAwait(false);
                    var reply = captures.Count < replies.Length ? replies[captures.Count] : UnexpectedRequestReply;
                    captures.Add(await ReadAsync<TRequest>(ctx).ConfigureAwait(false));
                    await AnswerAsync(ctx, reply).ConfigureAwait(false);
                    nextRequest = listener.GetContextAsync();
                }

                listener.Stop();
                // Stopping the listener faults the pending accept; observe it, it is expected.
                _ = nextRequest.ContinueWith(
                    accept => accept.Exception,
                    TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously);
                await invocation.ConfigureAwait(false);
                Assert.True(
                    captures.Count == replies.Length,
                    $"expected {replies.Length} request(s), received {captures.Count}: "
                    + string.Join(", ", captures.Select(c => c.Method + " " + c.Path)));
                return captures;
            }
        }

        private static async Task<TRequest> ReadAsync<TRequest>(HttpListenerContext ctx)
            where TRequest : CapturedRequest, new()
        {
            var captured = new TRequest
            {
                Method = ctx.Request.HttpMethod,
                Path = ctx.Request.Url.AbsolutePath,
                Query = ctx.Request.QueryString,
                RequestHeaders = ctx.Request.Headers,
            };
            using (var buffer = new MemoryStream())
            {
                await ctx.Request.InputStream.CopyToAsync(buffer).ConfigureAwait(false);
                captured.BodyBytes = buffer.ToArray();
            }
            captured.Body = Encoding.UTF8.GetString(captured.BodyBytes);
            return captured;
        }

        private static async Task AnswerAsync(HttpListenerContext ctx, Reply reply)
        {
            ctx.Response.StatusCode = reply.Status;
            ctx.Response.ContentType = "application/json";
            if (reply.Headers != null)
            {
                foreach (var header in reply.Headers)
                {
                    ctx.Response.AddHeader(header.Key, header.Value);
                }
            }
            var payload = Encoding.UTF8.GetBytes(reply.Body);
            await ctx.Response.OutputStream.WriteAsync(payload, 0, payload.Length).ConfigureAwait(false);
            ctx.Response.Close();
        }
    }
}
