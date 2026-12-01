using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Gemina.Sdk.Api;
using Gemina.Sdk.Client;
using Gemina.Sdk.Client.Auth;
using Gemina.Sdk.Model;
using Newtonsoft.Json.Linq;
using Polly;
using RestSharp;
using Xunit;

namespace Gemina.Sdk.Tests
{
    /// <summary>
    /// Wire-level tests: capture the raw request the SDK actually sends. For
    /// multipart uploads they parse every part (the file part's Content-Type
    /// and filename, and each form field's name and value); for URL uploads
    /// they read the serialized JSON body. Covers both upload paths — <c>ProcessDocumentAsync</c> (DocumentTransport)
    /// and <c>client.FileTag</c> (FileTagApiWithTypedUploads), the latter
    /// having historically sent every upload as
    /// <c>application/octet-stream</c> via the generated code.
    /// </summary>
    public partial class MultipartWireTests
    {
        // Real HEIC leader: box size + "ftypheic" major brand.
        private static readonly byte[] HeicBytes = BuildHeic();

        private static byte[] BuildHeic()
        {
            var bytes = new byte[64];
            bytes[3] = 0x18; // box size 24
            Encoding.ASCII.GetBytes("ftypheic").CopyTo(bytes, 4);
            return bytes;
        }

        private static readonly byte[] PngBytes = BuildPng();

        private static byte[] BuildPng()
        {
            var bytes = new byte[64];
            new byte[] { 0x89, 0x50, 0x4E, 0x47 }.CopyTo(bytes, 0);
            return bytes;
        }

        /// <summary>
        /// A file with a chosen name inside its own new temp directory, removed
        /// with that directory on dispose: no clobbering an existing file, no
        /// collisions between parallel runs, and the basename stays assertable.
        /// </summary>
        private sealed class TempFile : IDisposable
        {
            private readonly string _directory;

            public TempFile(string fileName, byte[] bytes)
            {
                _directory = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "gemina-wire-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(_directory);
                Path = System.IO.Path.Combine(_directory, fileName);
                File.WriteAllBytes(Path, bytes);
            }

            public string Path { get; }

            public void Dispose() => Directory.Delete(_directory, recursive: true);
        }

        /// <summary>A stream RestSharp cannot rewind or measure — like a network stream.</summary>
        private sealed class NonSeekableStream : Stream
        {
            private readonly MemoryStream _inner;

            public NonSeekableStream(byte[] bytes)
            {
                _inner = new MemoryStream(bytes);
            }

            public override bool CanRead => true;
            public override bool CanSeek => false;
            public override bool CanWrite => false;
            public override long Length => throw new NotSupportedException();
            public override long Position
            {
                get => throw new NotSupportedException();
                set => throw new NotSupportedException();
            }

            public override void Flush() { }
            public override int Read(byte[] buffer, int offset, int count) => _inner.Read(buffer, offset, count);
            public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
            public override void SetLength(long value) => throw new NotSupportedException();
            public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        }

        private sealed class Captured
        {
            /// <summary>The file part's Content-Type (multipart captures only).</summary>
            public string ContentType;
            /// <summary>The file part's filename (multipart captures only).</summary>
            public string FileName;
            /// <summary>The file part's content exactly as sent (multipart captures only).</summary>
            public byte[] FileBytes;
            /// <summary>Every multipart part, in wire order (multipart captures only).</summary>
            public List<MultipartPart> Parts;
            public string Method;
            public string Path;
            public string ExternalId;
            /// <summary>The request body exactly as sent.</summary>
            public byte[] BodyBytes;
            /// <summary><see cref="BodyBytes"/> read as UTF-8, for text bodies such as the URL submit's JSON.</summary>
            public string Body;
            public System.Collections.Specialized.NameValueCollection RequestHeaders;
        }

        private sealed class MultipartPart
        {
            public string Name;
            /// <summary>Null for a plain form field.</summary>
            public string FileName;
            /// <summary>The RFC 5987 <c>filename*</c> parameter, decoded; null when absent.</summary>
            public string FileNameStar;
            /// <summary>The part's own Content-Type header; null when it has none.</summary>
            public string ContentType;
            /// <summary>The part's content exactly as sent.</summary>
            public byte[] Bytes;
            /// <summary><see cref="Bytes"/> read as UTF-8, for form fields.</summary>
            public string Value;
        }

        /// <summary>One scripted response of the capture server.</summary>
        private sealed class Reply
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

        /// <summary>Captures a multipart request and parses its parts; the file part must be present.</summary>
        private static async Task<Captured> CaptureAsync(
            Func<GeminaClient, Task> call,
            Func<string, GeminaClient> clientFactory = null,
            int responseStatus = 500,
            string responseBody = "{}",
            IDictionary<string, string> responseHeaders = null)
        {
            var captured = await CaptureRequestAsync(call, clientFactory, responseStatus, responseBody, responseHeaders)
                .ConfigureAwait(false);
            return WithFilePart(captured);
        }

        /// <summary>Parses <paramref name="captured"/>'s multipart body; the file part must be present.</summary>
        private static Captured WithFilePart(Captured captured)
        {
            captured.Parts = ParseMultipart(captured.RequestHeaders["Content-Type"], captured.BodyBytes);
            var file = Assert.Single(captured.Parts, p => p.Name == "file");
            captured.ContentType = file.ContentType;
            captured.FileName = file.FileName;
            captured.FileBytes = file.Bytes;
            return captured;
        }

        /// <summary>
        /// Captures the raw request the SDK sends: path, query, headers and the whole body.
        /// The call's exception is ignored (the default reply is a 500).
        /// </summary>
        private static async Task<Captured> CaptureRequestAsync(
            Func<GeminaClient, Task> call,
            Func<string, GeminaClient> clientFactory = null,
            int responseStatus = 500,
            string responseBody = "{}",
            IDictionary<string, string> responseHeaders = null)
        {
            var captured = await CaptureRequestsAsync(
                async baseUrl =>
                {
                    var client = clientFactory != null ? clientFactory(baseUrl) : new GeminaClient("probe-key", baseUrl);
                    try
                    {
                        await call(client).ConfigureAwait(false);
                    }
                    catch (Exception)
                    {
                        // Expected for the default 500 response.
                    }
                },
                new Reply(responseStatus, responseBody, responseHeaders)).ConfigureAwait(false);
            return Assert.Single(captured);
        }

        /// <summary>The answer to a request beyond the scripted replies: recorded, and refused.</summary>
        private static readonly Reply UnexpectedRequestReply = new Reply(500, "{\"detail\":\"unexpected request\"}");

        /// <summary>
        /// Runs <paramref name="call"/> against a loopback server (its base URL, no trailing
        /// slash) and captures every request that arrives until the call finishes. The
        /// requests are answered with <paramref name="replies"/> in order; any request beyond
        /// them is still recorded and answered with a 500, so the call never waits on an
        /// unanswered request and the count check below sees it. The call's exceptions
        /// propagate, and the capture fails unless exactly <c>replies.Length</c> requests
        /// arrived.
        /// </summary>
        private static async Task<List<Captured>> CaptureRequestsAsync(Func<string, Task> call, params Reply[] replies)
        {
            var port = JsonResponseServer.GetFreePort();
            var prefix = $"http://127.0.0.1:{port}/";
            using (var listener = new HttpListener())
            {
                listener.Prefixes.Add(prefix);
                listener.Start();

                var captures = new List<Captured>();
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
                    captures.Add(await CaptureAsync(ctx).ConfigureAwait(false));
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

        private static async Task<Captured> CaptureAsync(HttpListenerContext ctx)
        {
            var captured = new Captured
            {
                Method = ctx.Request.HttpMethod,
                Path = ctx.Request.Url.AbsolutePath,
                ExternalId = ctx.Request.QueryString["external_id"],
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

        /// <summary>
        /// Splits a multipart/form-data body into its parts by the boundary
        /// the request declared, at the byte level so a binary file part is
        /// kept exactly as sent, along with each part's name, filename and
        /// Content-Type.
        /// </summary>
        private static List<MultipartPart> ParseMultipart(string requestContentType, byte[] body)
        {
            Assert.NotNull(requestContentType);
            var boundary = Regex.Match(requestContentType, "boundary=\"?(?<b>[^\";]+)\"?");
            Assert.True(boundary.Success, "no multipart boundary in Content-Type: " + requestContentType);

            // The body opens with "--boundary"; every later delimiter is
            // "\r\n--boundary" (the CRLF ends the previous part), so a part's
            // content can't end it early.
            var dashBoundary = "--" + boundary.Groups["b"].Value;
            var delimiter = Encoding.ASCII.GetBytes("\r\n" + dashBoundary);
            var headerBlockEnd = Encoding.ASCII.GetBytes("\r\n\r\n");
            Assert.True(BytesAt(body, 0, dashBoundary), "multipart body does not open with its boundary");

            var parts = new List<MultipartPart>();
            var position = dashBoundary.Length;
            while (!BytesAt(body, position, "--"))
            {
                Assert.True(BytesAt(body, position, "\r\n"), "malformed multipart delimiter at byte " + position);
                var headersStart = position + 2;
                var next = IndexOf(body, delimiter, headersStart);
                Assert.True(next >= 0, "multipart body is not closed by its boundary");
                var headersEnd = IndexOf(body, headerBlockEnd, headersStart);
                Assert.True(headersEnd >= headersStart && headersEnd + 4 <= next,
                    "multipart part without a header block at byte " + headersStart);

                var content = new byte[next - (headersEnd + 4)];
                Array.Copy(body, headersEnd + 4, content, 0, content.Length);
                var part = new MultipartPart { Bytes = content, Value = Encoding.UTF8.GetString(content) };
                var head = Encoding.UTF8.GetString(body, headersStart, headersEnd - headersStart);
                foreach (var header in head.Split(new[] { "\r\n" }, StringSplitOptions.None))
                {
                    var colon = header.IndexOf(':');
                    Assert.True(colon > 0, "malformed multipart part header: " + header);
                    var headerName = header.Substring(0, colon).Trim();
                    var headerValue = header.Substring(colon + 1).Trim();
                    if (headerName.Equals("Content-Type", StringComparison.OrdinalIgnoreCase))
                    {
                        part.ContentType = headerValue;
                    }
                    else if (headerName.Equals("Content-Disposition", StringComparison.OrdinalIgnoreCase))
                    {
                        part.Name = DispositionParameter(headerValue, "name");
                        part.FileName = DispositionParameter(headerValue, "filename");
                        part.FileNameStar = ExtendedDispositionParameter(headerValue, "filename");
                    }
                }

                Assert.True(part.Name != null, "multipart part without a name:\n" + head);
                parts.Add(part);
                position = next + delimiter.Length;
            }

            return parts;
        }

        /// <summary>The index of <paramref name="needle"/> in <paramref name="haystack"/> at or after <paramref name="from"/>, or -1.</summary>
        private static int IndexOf(byte[] haystack, byte[] needle, int from)
        {
            for (var i = from; i <= haystack.Length - needle.Length; i++)
            {
                var j = 0;
                while (j < needle.Length && haystack[i + j] == needle[j])
                {
                    j++;
                }

                if (j == needle.Length)
                {
                    return i;
                }
            }

            return -1;
        }

        /// <summary>Whether <paramref name="bytes"/> holds the ASCII text <paramref name="ascii"/> at <paramref name="index"/>.</summary>
        private static bool BytesAt(byte[] bytes, int index, string ascii)
        {
            if (index < 0 || index + ascii.Length > bytes.Length)
            {
                return false;
            }

            for (var k = 0; k < ascii.Length; k++)
            {
                if (bytes[index + k] != (byte)ascii[k])
                {
                    return false;
                }
            }

            return true;
        }

        /// <summary>Reads one Content-Disposition parameter, quoted or bare; null when absent.</summary>
        private static string DispositionParameter(string disposition, string parameter)
        {
            var match = Regex.Match(
                disposition,
                "(?:^|;)\\s*" + parameter + "=(?:\"(?<v>[^\"]*)\"|(?<v>[^;\\s]*))",
                RegexOptions.IgnoreCase);
            return match.Success ? match.Groups["v"].Value : null;
        }

        /// <summary>
        /// Reads one RFC 5987 extended parameter (<c>filename*=utf-8''%D7%97...</c>) and
        /// decodes it; null when absent. Only UTF-8 is accepted, as the API reads it.
        /// </summary>
        private static string ExtendedDispositionParameter(string disposition, string parameter)
        {
            var match = Regex.Match(
                disposition,
                "(?:^|;)\\s*" + parameter + "\\*=(?<charset>[^']*)'[^']*'(?<v>[^;\\s]*)",
                RegexOptions.IgnoreCase);
            if (!match.Success)
            {
                return null;
            }

            Assert.Equal("utf-8", match.Groups["charset"].Value, ignoreCase: true);
            return Uri.UnescapeDataString(match.Groups["v"].Value);
        }

        private static List<string> ValuesOf(IEnumerable<MultipartPart> parts, string name)
            => parts.Where(p => p.Name == name).Select(p => p.Value).ToList();

        private static string SingleValue(IEnumerable<MultipartPart> parts, string name)
            => Assert.Single(parts, p => p.Name == name).Value;

        private static readonly List<UploadExtractionTypeEnum> Types =
            new List<UploadExtractionTypeEnum> { UploadExtractionTypeEnum.InvoiceHeaders };

        // ---- Documents path (DocumentTransport) ----

        [Fact]
        public async Task Documents_ProcessDocument429KeepsTheResponseHeadersOnTheApiException()
        {
            // Regression: the helper transport built its ApiException without
            // the response headers, so a caller couldn't read Retry-After.
            // Since 0.19.0 the 429 envelope raises the processing error, as in
            // SubmitDocumentAsync; the ApiException is its InnerException.
            const string body = "{\"status\":\"failed\",\"data\":null,\"meta\":null,\"errors\":[{\"error_code\":\"QUOTA_EXCEEDED\"}]}";
            GeminaProcessingException failure = null;
            await CaptureRequestsAsync(
                async baseUrl =>
                {
                    failure = await Assert.ThrowsAsync<GeminaProcessingException>(
                        () => new GeminaClient("probe-key", baseUrl).ProcessDocumentAsync(new MemoryStream(PngBytes), Types));
                },
                new Reply(429, body, new Dictionary<string, string> { ["Retry-After"] = "30" })).ConfigureAwait(false);

            Assert.Equal(429, failure.HttpStatus);
            var error = Assert.IsType<ApiException>(failure.InnerException);
            Assert.Equal(429, error.ErrorCode);
            Assert.Equal(body, error.ErrorContent);
            Assert.Contains("30", error.Headers["Retry-After"]);
        }

        [Fact]
        public async Task Documents_HeicStream_NoFileName_SendsImageHeicAndDocumentHeic()
        {
            var captured = await CaptureAsync(
                c => c.ProcessDocumentAsync(new MemoryStream(HeicBytes), Types));

            Assert.Equal("image/heic", captured.ContentType);
            Assert.Equal("document.heic", captured.FileName);
        }

        [Fact]
        public async Task Documents_HeicFile_SendsImageHeicWithRealName()
        {
            using (var tmp = new TempFile("probe-photo.heic", HeicBytes))
            {
                var captured = await CaptureAsync(
                    c => c.ProcessDocumentAsync(GeminaDocumentSource.FromFile(tmp.Path), Types));

                Assert.Equal("image/heic", captured.ContentType);
                Assert.Equal("probe-photo.heic", captured.FileName);
            }
        }

        [Fact]
        public async Task Documents_PngStream_NoFileName_ControlStaysSniffed()
        {
            var captured = await CaptureAsync(
                c => c.ProcessDocumentAsync(new MemoryStream(PngBytes), Types));

            Assert.Equal("image/png", captured.ContentType);
            Assert.Equal("document.png", captured.FileName);
        }

        [Fact]
        public async Task Documents_Guard_TwoTypesWithOptions_SendsEachValueAsItsOwnPlainPart()
        {
            // Guard (passes before and after the 0.17.2 multipart fix):
            // DocumentTransport builds this body itself, so it already sends
            // what FastAPI's List[...] = Form(...) needs. Pins it so a change
            // can't regress to the joined list (TypeScript, Python) or the
            // JSON-quoted scalars (Java) the other SDKs shipped.
            var templateId = Guid.Parse("6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b");
            using (var tmp = new TempFile("probe-two-types.png", PngBytes))
            {
                var captured = await CaptureAsync(c => c.ProcessDocumentAsync(
                    GeminaDocumentSource.FromFile(tmp.Path),
                    // Not alphabetical, so a sorted or reversed list can't pass.
                    new List<UploadExtractionTypeEnum>
                    {
                        UploadExtractionTypeEnum.InvoiceLineItems,
                        UploadExtractionTypeEnum.InvoiceHeaders,
                    },
                    new ProcessDocumentOptions
                    {
                        ExternalId = "wire-two-types",
                        ModelType = ModelType.Velox,
                        TemplateId = templateId,
                        Thinking = true,
                        Correction = false,
                    }));

                // Two bare extraction_types parts, one value each, in request order.
                Assert.Equal(new[] { "invoice_line_items", "invoice_headers" }, ValuesOf(captured.Parts, "extraction_types"));

                // Scalars as plain text, booleans lowercase, the explicit false included.
                Assert.Equal("velox", SingleValue(captured.Parts, "model_type"));
                Assert.Equal("6f1c2a9e-3b4d-4e5f-8a7b-9c0d1e2f3a4b", SingleValue(captured.Parts, "template_id"));
                Assert.Equal("true", SingleValue(captured.Parts, "thinking"));
                Assert.Equal("false", SingleValue(captured.Parts, "correction"));
                Assert.Equal("wire-two-types", SingleValue(captured.Parts, "external_id"));
                Assert.All(captured.Parts.Where(p => p.Name != "file"), p =>
                {
                    Assert.Null(p.FileName);
                    Assert.True(p.ContentType == null || p.ContentType.StartsWith("text/plain", StringComparison.Ordinal),
                        $"{p.Name} sent as {p.ContentType}, not a plain form field");
                });

                // Options left out (evaluation, include_coordinates, end_user_id) are not sent at all.
                Assert.Equal(
                    new[] { "correction", "external_id", "extraction_types", "file", "model_type", "template_id", "thinking" },
                    captured.Parts.Select(p => p.Name).Distinct().OrderBy(n => n, StringComparer.Ordinal));

                // The file part is unchanged by the extra fields, byte for byte.
                Assert.Equal("image/png", captured.ContentType);
                Assert.Equal("probe-two-types.png", captured.FileName);
                Assert.Equal(PngBytes, captured.FileBytes);
            }
        }

        // ---- Documents by URL (POST /api/v1/documents/requests/web, JSON) ----

        private const string SampleUrl =
            "https://api.gemina.co/api/v1/users/tutorial-samples/invoice/2/sample-invoice-1.png";

        [Fact]
        public async Task DocumentsByUrl_Guard_SerializedBodyCarriesCallersExternalId()
        {
            // Guard: the URL body has always used the spec's camelCase
            // "externalId"; the backend reader that only read "external_id"
            // was the bug, fixed server-side. Pins the key on the wire.
            var captured = await CaptureRequestAsync(c => c.ProcessDocumentAsync(
                GeminaDocumentSource.FromUrl(SampleUrl), Types,
                new ProcessDocumentOptions { ExternalId = "wire-url-42" }));

            Assert.Equal("/api/v1/documents/requests/web", captured.Path);
            var body = JObject.Parse(captured.Body);
            Assert.Equal("wire-url-42", (string)body["externalId"]);
            Assert.Null(body["external_id"]);
            Assert.Equal(SampleUrl, (string)body["url"]);
            Assert.Equal(new[] { "invoice_headers" }, body["extractionTypes"].ToObject<string[]>());
        }

        [Fact]
        public async Task DocumentsByUrl_Guard_SerializedBodyCarriesGeneratedExternalIdWhenOmitted()
        {
            // Guard: with no ExternalId the SDK generates one, and it goes on
            // the wire under the same camelCase key.
            var captured = await CaptureRequestAsync(c => c.ProcessDocumentAsync(
                GeminaDocumentSource.FromUrl(SampleUrl), Types));

            var body = JObject.Parse(captured.Body);
            Assert.True(Guid.TryParse((string)body["externalId"], out _),
                "externalId missing or not a generated GUID in: " + captured.Body);
            Assert.Null(body["external_id"]);
        }

        // ---- FileTag raw-key path (POST /api/v1/filetag) ----

        [Fact]
        public async Task FileTag_PngFileStream_SendsImagePngWithRealFileName()
        {
            // Regression: through the raw generated FileTagApi this part went
            // out as application/octet-stream, breaking every FileTag upload
            // against the content-type-driven endpoint.
            using (var tmp = new TempFile("probe-invoice.png", PngBytes))
            {
                using (var fs = File.OpenRead(tmp.Path))
                {
                    var stream = fs;
                    var captured = await CaptureAsync(
                        c => c.FileTag.TagDocumentAsync(stream));

                    Assert.Equal("image/png", captured.ContentType);
                    Assert.Equal("probe-invoice.png", captured.FileName);
                    Assert.Equal("/api/v1/filetag", captured.Path);
                    Assert.Equal("probe-key", captured.RequestHeaders["X-API-Key"]);
                }
            }
        }

        [Fact]
        public async Task FileTag_Sync_HeicStream_NoFileName_SendsImageHeicAndDocumentHeic()
        {
            var captured = await CaptureAsync(
                c => Task.Run(() => c.FileTag.TagDocument(new MemoryStream(HeicBytes))));

            Assert.Equal("image/heic", captured.ContentType);
            Assert.Equal("document.heic", captured.FileName);
        }

        [Fact]
        public async Task FileTag_UnnamedNonSeekableStream_SynthesizesDocumentHeic()
        {
            // A network-like stream: no name, no seeking — the sniffed bytes
            // must still produce both the content type and the extension.
            var captured = await CaptureAsync(
                c => c.FileTag.TagDocumentAsync(new NonSeekableStream(HeicBytes)));

            Assert.Equal("image/heic", captured.ContentType);
            Assert.Equal("document.heic", captured.FileName);
        }

        [Fact]
        public async Task FileTag_PreservesTheOptionalRequestReferenceOnTheWire()
        {
            var captured = await CaptureAsync(c => c.FileTag.TagDocumentAsync(
                new MemoryStream(PngBytes), externalId: "tutorial & scope"));
            Assert.Equal("tutorial & scope", captured.ExternalId);
            Assert.Equal("image/png", captured.ContentType);
        }

        [Fact]
        public async Task FileTag_WithHttpInfo_SurfacesStatusHeadersAndParsedBody()
        {
            Gemina.Sdk.Client.ApiResponse<FileTagResultOutDTO> response = null;
            var captured = await CaptureAsync(
                async c => { response = await c.FileTag.TagDocumentWithHttpInfoAsync(new MemoryStream(PngBytes)); },
                responseStatus: 200,
                responseBody: FileTagTransportTests.ResultBody,
                responseHeaders: new Dictionary<string, string> { { "X-Wire-Probe", "wire-123" } });

            Assert.Equal("image/png", captured.ContentType);
            Assert.NotNull(response);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("2026-07-01_acme_invoice.pdf", response.Data.SuggestedFilename);
            Assert.True(response.Headers.ContainsKey("X-Wire-Probe"),
                "X-Wire-Probe not surfaced; headers present: " + string.Join(", ", response.Headers.Keys));
            Assert.Contains("wire-123", response.Headers["X-Wire-Probe"]);
        }

        // ---- FileTag by-user path (POST /api/v1/filetag/user) ----

        [Fact]
        public async Task FileTag_ByUser_SendsBearerAndTypedPart()
        {
            var captured = await CaptureAsync(
                c => c.FileTag.TagDocumentByUserAsync(new MemoryStream(HeicBytes)),
                clientFactory: baseUrl => GeminaClient.WithSessionToken("session-jwt", baseUrl));

            Assert.Equal("/api/v1/filetag/user", captured.Path);
            Assert.Equal("Bearer session-jwt", captured.RequestHeaders["Authorization"]);
            Assert.Equal("image/heic", captured.ContentType);
            Assert.Equal("document.heic", captured.FileName);
        }

        // ---- Hebrew filenames on the helper transports (filename*) ----

        private const string HebrewName = "חשבונית.png";

        [Fact]
        public async Task Documents_HebrewFileName_FilenameStarCarriesTheFullBasename()
        {
            // Defect (bug 7): RestSharp wrote only filename="=?utf-8?B?...?=",
            // which the API stores literally.
            using (var tmp = new TempFile(HebrewName, PngBytes))
            {
                var captured = await CaptureAsync(
                    c => c.ProcessDocumentAsync(GeminaDocumentSource.FromFile(tmp.Path), Types));

                Assert.Equal(HebrewName, Assert.Single(captured.Parts, p => p.Name == "file").FileNameStar);
                Assert.Equal("image/png", captured.ContentType);
            }
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public async Task FileTag_HebrewFileName_FilenameStarCarriesTheFullBasename(bool sync)
        {
            // Defect (bug 7), as on the documents path.
            using (var tmp = new TempFile(HebrewName, PngBytes))
            using (var fs = File.OpenRead(tmp.Path))
            {
                var captured = await CaptureAsync(c => sync
                    ? Task.Run(() => c.FileTag.TagDocument(fs))
                    : c.FileTag.TagDocumentAsync(fs));

                Assert.Equal(HebrewName, Assert.Single(captured.Parts, p => p.Name == "file").FileNameStar);
                Assert.Equal("image/png", captured.ContentType);
            }
        }

        // ---- Generated multipart calls: resume (POST /api/v1/documents/tutorials/{id}/resume) ----
        //
        // These go through the generated DocumentApi on the default client
        // (client.Documents), so they exercise the ApiClient.mustache file-part
        // writer (config/templates/csharp) and the InterceptRequest hook
        // (Helpers/ApiClientInterceptors.cs).

        private static readonly Guid AttemptId = Guid.Parse("0b6f4f8e-6d0a-4c39-9b7e-2f1d3c5a7e90");
        private static readonly string ResumePath = $"/api/v1/documents/tutorials/{AttemptId}/resume";

        private static readonly byte[] PdfBytes = Encoding.ASCII.GetBytes("%PDF-1.7\n%resume probe\n%%EOF\n");

        private static Task<ApiResponse<DocumentProcessingResultOutDTO>> ResumeAsync(IDocumentApi documents, Stream file, bool sync)
            => sync
                ? Task.Run(() => documents.ResumeTutorialRequestWithHttpInfo(AttemptId, file))
                : documents.ResumeTutorialRequestWithHttpInfoAsync(AttemptId, file);

        /// <summary>Resumes through the default client against a server that answers one 200 in-process body.</summary>
        private static async Task<(Captured Request, ApiResponse<DocumentProcessingResultOutDTO> Response)> CaptureResumeAsync(Stream file, bool sync)
        {
            ApiResponse<DocumentProcessingResultOutDTO> response = null;
            var captured = await CaptureRequestsAsync(
                async baseUrl => { response = await ResumeAsync(new GeminaClient("probe-key", baseUrl).Documents, file, sync); },
                new Reply(200, DocumentTransportTests.InProcessResultBody));
            return (Assert.Single(captured), response);
        }

        private static string Sha256(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes));

        /// <summary>The request went out with no body and no multipart Content-Type (bodyless, as the API accepts).</summary>
        private static void AssertBodyless(Captured request)
        {
            Assert.Empty(request.BodyBytes);
            Assert.Null(request.RequestHeaders["Content-Type"]);
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public async Task GeneratedResume_NoFile_SendsNoBodyAndNoMultipartContentType(bool sync)
        {
            // Defect (bug 3): sent RestSharp's zero-part multipart body
            // (--b\r\n\r\n--b--\r\n), which the API answers with a 400.
            var (request, response) = await CaptureResumeAsync(null, sync);

            Assert.Equal(("POST", ResumePath), (request.Method, request.Path));
            AssertBodyless(request);
            Assert.Equal("probe-key", request.RequestHeaders["X-API-Key"]);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal(Guid.Parse("aacc54d2-1bee-4114-8c80-92cb5148a098"), response.Data.Meta.CorrelationId);
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public async Task GeneratedResume_FileStream_SendsOnePartWithItsNameTypeAndBytes(bool sync)
        {
            // Defect (bug 4): the generated writer sent every part as
            // application/octet-stream.
            using (var tmp = new TempFile("probe-resume.pdf", PdfBytes))
            using (var fs = File.OpenRead(tmp.Path))
            {
                var (request, _) = await CaptureResumeAsync(fs, sync);

                Assert.Equal(ResumePath, request.Path);
                WithFilePart(request);
                Assert.Single(request.Parts);
                Assert.Equal("probe-resume.pdf", request.FileName);
                Assert.Equal("application/pdf", request.ContentType);
                Assert.Equal(Sha256(PdfBytes), Sha256(request.FileBytes));
            }
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public async Task GeneratedResume_PngBytesNamedHeic_SendsImagePng(bool sync)
        {
            // Defect (bug 4): recognised bytes win over the extension, as in
            // the helper transports (MediaTypeResolver).
            using (var tmp = new TempFile("mislabeled.heic", PngBytes))
            using (var fs = File.OpenRead(tmp.Path))
            {
                var (request, _) = await CaptureResumeAsync(fs, sync);

                WithFilePart(request);
                Assert.Equal("mislabeled.heic", request.FileName);
                Assert.Equal("image/png", request.ContentType);
            }
        }

        [Fact]
        public async Task GeneratedResume_UnnamedStream_IsNamedFromItsBytes()
        {
            // Defect (bug 4): a non-FileStream was named no_file_name_provided.
            var (request, _) = await CaptureResumeAsync(new MemoryStream(PngBytes), sync: false);

            WithFilePart(request);
            Assert.Equal("document.png", request.FileName);
            Assert.Equal("image/png", request.ContentType);
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public async Task GeneratedResume_HebrewFileName_FilenameStarCarriesTheFullBasename(bool sync)
        {
            // Defect (bug 4): the generated writer wrote no filename*.
            using (var tmp = new TempFile(HebrewName, PngBytes))
            using (var fs = File.OpenRead(tmp.Path))
            {
                var (request, _) = await CaptureResumeAsync(fs, sync);

                WithFilePart(request);
                Assert.Equal(HebrewName, Assert.Single(request.Parts).FileNameStar);
            }
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public async Task GeneratedResume_Guard_409RaisesApiExceptionWithStatusAndRawBody(bool sync)
        {
            // Guard: the default client's ExceptionFactory surfaces a resume
            // conflict with its status and the raw body, which batch G reads.
            const string conflict =
                "{\"status\":\"failed\",\"data\":null,\"meta\":null," +
                "\"errors\":[{\"error_code\":\"CONFLICT_ERROR\",\"description\":\"attempt already resumed\"}]}";
            ApiException error = null;
            await CaptureRequestsAsync(
                async baseUrl =>
                {
                    error = await Assert.ThrowsAsync<ApiException>(
                        () => ResumeAsync(new GeminaClient("probe-key", baseUrl).Documents, null, sync));
                },
                new Reply(409, conflict));

            Assert.Equal(409, error.ErrorCode);
            Assert.Equal(conflict, error.ErrorContent);
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public async Task GeneratedResume_NoFile_KeepsOAuthThroughTheHook(bool sync)
        {
            // Defect (bug 3) with OAuth client credentials configured: the
            // generated authenticator fetches the token and sends it, and the
            // request still goes out bodyless.
            ApiResponse<DocumentProcessingResultOutDTO> response = null;
            var captured = await CaptureRequestsAsync(
                async baseUrl =>
                {
                    var documents = new DocumentApi(new Configuration
                    {
                        BasePath = baseUrl,
                        ApiKey = new Dictionary<string, string> { { "X-API-Key", "probe-key" } },
                        OAuthTokenUrl = baseUrl + "/oauth/token",
                        OAuthClientId = "probe-client",
                        OAuthClientSecret = "probe-secret",
                        OAuthFlow = OAuthFlow.APPLICATION,
                    });
                    response = await ResumeAsync(documents, null, sync);
                },
                new Reply(200, "{\"access_token\":\"probe-oauth-token\",\"token_type\":\"bearer\"}"),
                new Reply(200, DocumentTransportTests.InProcessResultBody));

            Assert.Equal("/oauth/token", captured[0].Path);
            Assert.Contains("grant_type=client_credentials", captured[0].Body);
            Assert.Equal(ResumePath, captured[1].Path);
            AssertBodyless(captured[1]);
            Assert.Equal("Bearer probe-oauth-token", captured[1].RequestHeaders["Authorization"]);
            Assert.Equal("probe-key", captured[1].RequestHeaders["X-API-Key"]);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        }

        /// <summary>
        /// Generated calls with a configured retry policy. <see cref="RetryConfiguration"/> is
        /// static, so this collection runs on its own: a policy left set would retry every
        /// other test's generated calls.
        /// </summary>
        [Collection(RetryConfigurationCollection.Name)]
        public class UnderRetryPolicy
        {
            /// <summary>Sets a policy that retries a 503 once, for the sync or the async client.</summary>
            private static void RetryA503Once(bool sync)
            {
                if (sync)
                {
                    RetryConfiguration.RetryPolicy = Policy
                        .HandleResult<RestResponse>(r => r.StatusCode == HttpStatusCode.ServiceUnavailable)
                        .Retry(1);
                }
                else
                {
                    RetryConfiguration.AsyncRetryPolicy = Policy
                        .HandleResult<RestResponse>(r => r.StatusCode == HttpStatusCode.ServiceUnavailable)
                        .RetryAsync(1);
                }
            }

            [Theory]
            [InlineData(true)]
            [InlineData(false)]
            public async Task GeneratedResume_NoFile_KeepsTheRetryPolicyThroughTheHook(bool sync)
            {
                // Defect (bug 3) under a configured policy: the 503 is
                // retried on the same request, and both attempts go out
                // bodyless with their auth header.
                RetryA503Once(sync);

                try
                {
                    ApiResponse<DocumentProcessingResultOutDTO> response = null;
                    var captured = await CaptureRequestsAsync(
                        async baseUrl => { response = await ResumeAsync(new GeminaClient("probe-key", baseUrl).Documents, null, sync); },
                        new Reply(503),
                        new Reply(200, DocumentTransportTests.InProcessResultBody));

                    Assert.All(captured, attempt =>
                    {
                        Assert.Equal(ResumePath, attempt.Path);
                        AssertBodyless(attempt);
                        Assert.Equal("probe-key", attempt.RequestHeaders["X-API-Key"]);
                    });
                    Assert.Equal(HttpStatusCode.OK, response.StatusCode);
                }
                finally
                {
                    RetryConfiguration.RetryPolicy = null;
                    RetryConfiguration.AsyncRetryPolicy = null;
                }
            }

            [Theory]
            [InlineData(true, false)]
            [InlineData(false, false)]
            [InlineData(true, true)]
            [InlineData(false, true)]
            public async Task GeneratedResume_New_ARetryPolicyExhaustedOnA503KeepsTheLast503(bool sync, bool withHttpInfo)
            {
                // Review round 2 (#4): the policy's last handled response was
                // dropped, and both calls threw "No response was received" with
                // status 0. Now the last 503 is read as one without a policy:
                // the exception factory throws its ApiException for both calls.
                RetryA503Once(sync);
                var body = "{\"detail\":\"overloaded\"}";
                var headers = new Dictionary<string, string> { ["Retry-After"] = "30" };

                try
                {
                    ApiException error = null;
                    var captured = await CaptureRequestsAsync(
                        async baseUrl =>
                        {
                            var documents = new GeminaClient("probe-key", baseUrl).Documents;
                            error = await Assert.ThrowsAsync<ApiException>(() => withHttpInfo
                                ? ResumeAsync(documents, null, sync)
                                : sync
                                    ? Task.Run(() => documents.ResumeTutorialRequest(AttemptId))
                                    : documents.ResumeTutorialRequestAsync(AttemptId));
                        },
                        new Reply(503, body, headers),
                        new Reply(503, body, headers));

                    Assert.Equal(2, captured.Count);
                    Assert.Equal(503, error.ErrorCode);
                    Assert.Equal(body, error.ErrorContent);
                    Assert.Equal(new[] { "30" }, error.Headers["Retry-After"]);
                    Assert.Equal("Error calling ResumeTutorialRequest: " + body, error.Message);
                }
                finally
                {
                    RetryConfiguration.RetryPolicy = null;
                    RetryConfiguration.AsyncRetryPolicy = null;
                }
            }
        }
    }

    /// <summary>Tests that set the static <see cref="RetryConfiguration"/> run in this collection, alone.</summary>
    [CollectionDefinition(Name, DisableParallelization = true)]
    public class RetryConfigurationCollection
    {
        public const string Name = "RetryConfiguration";
    }
}
