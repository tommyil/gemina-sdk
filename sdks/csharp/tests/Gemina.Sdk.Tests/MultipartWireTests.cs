using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Gemina.Sdk.Model;
using Newtonsoft.Json.Linq;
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
    public class MultipartWireTests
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
            /// <summary>The part's own Content-Type header; null when it has none.</summary>
            public string ContentType;
            /// <summary>The part's content exactly as sent.</summary>
            public byte[] Bytes;
            /// <summary><see cref="Bytes"/> read as UTF-8, for form fields.</summary>
            public string Value;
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
            captured.Parts = ParseMultipart(captured.RequestHeaders["Content-Type"], captured.BodyBytes);
            var file = Assert.Single(captured.Parts, p => p.Name == "file");
            captured.ContentType = file.ContentType;
            captured.FileName = file.FileName;
            captured.FileBytes = file.Bytes;
            return captured;
        }

        /// <summary>Captures the raw request the SDK sends: path, query, headers and the whole body.</summary>
        private static async Task<Captured> CaptureRequestAsync(
            Func<GeminaClient, Task> call,
            Func<string, GeminaClient> clientFactory = null,
            int responseStatus = 500,
            string responseBody = "{}",
            IDictionary<string, string> responseHeaders = null)
        {
            var port = GetFreePort();
            var prefix = $"http://127.0.0.1:{port}/";
            using (var listener = new HttpListener())
            {
                listener.Prefixes.Add(prefix);
                listener.Start();

                var captured = new Captured();
                byte[] body = null;
                var serverTask = Task.Run(async () =>
                {
                    var ctx = await listener.GetContextAsync().ConfigureAwait(false);
                    captured.Path = ctx.Request.Url.AbsolutePath;
                    captured.ExternalId = ctx.Request.QueryString["external_id"];
                    captured.RequestHeaders = ctx.Request.Headers;
                    using (var buffer = new MemoryStream())
                    {
                        await ctx.Request.InputStream.CopyToAsync(buffer).ConfigureAwait(false);
                        body = buffer.ToArray();
                    }
                    ctx.Response.StatusCode = responseStatus;
                    ctx.Response.ContentType = "application/json";
                    if (responseHeaders != null)
                    {
                        foreach (var header in responseHeaders)
                        {
                            ctx.Response.AddHeader(header.Key, header.Value);
                        }
                    }
                    var payload = Encoding.UTF8.GetBytes(responseBody);
                    await ctx.Response.OutputStream.WriteAsync(payload, 0, payload.Length).ConfigureAwait(false);
                    ctx.Response.Close();
                });

                var baseUrl = prefix.TrimEnd('/');
                var client = clientFactory != null ? clientFactory(baseUrl) : new GeminaClient("probe-key", baseUrl);
                try
                {
                    await call(client).ConfigureAwait(false);
                }
                catch (Exception)
                {
                    // Expected for the default 500 response.
                }

                await serverTask.ConfigureAwait(false);
                listener.Stop();

                Assert.NotNull(body);
                captured.BodyBytes = body;
                captured.Body = Encoding.UTF8.GetString(body);
                return captured;
            }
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

        private static List<string> ValuesOf(IEnumerable<MultipartPart> parts, string name)
            => parts.Where(p => p.Name == name).Select(p => p.Value).ToList();

        private static string SingleValue(IEnumerable<MultipartPart> parts, string name)
            => Assert.Single(parts, p => p.Name == name).Value;

        private static int GetFreePort()
        {
            var l = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0);
            l.Start();
            var port = ((IPEndPoint)l.LocalEndpoint).Port;
            l.Stop();
            return port;
        }

        private static readonly List<UploadExtractionTypeEnum> Types =
            new List<UploadExtractionTypeEnum> { UploadExtractionTypeEnum.InvoiceHeaders };

        // ---- Documents path (DocumentTransport) ----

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
    }
}
