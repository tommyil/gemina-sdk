// Live smoke test: calls GET /v1/retrieval/status with a real API key.
// Usage: GEMINA_BASE_URL=... GEMINA_API_KEY=... dotnet run --project smoke
//
// Opt-in, paid scenarios: each UPLOADS a document and spends credits, so it
// must never run against production by accident. Enable them explicitly
// against a staging key that has credits (set a flag to 1; tools/smoke.py lists them).
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Threading.Tasks;
using Gemina.Sdk;
using Gemina.Sdk.Model;

var baseUrl = Environment.GetEnvironmentVariable("GEMINA_BASE_URL") ?? GeminaClient.DefaultBaseUrl;
var apiKey = Environment.GetEnvironmentVariable("GEMINA_API_KEY");

if (string.IsNullOrWhiteSpace(apiKey))
{
    Console.Error.WriteLine("GEMINA_API_KEY environment variable is not set.");
    return 1;
}

var scenarios = new (string Flag, string Name, Func<GeminaClient, Task> Run)[]
{
    ("GEMINA_SMOKE_TWO_TYPES", "two-types", Smoke.TwoTypesAsync),
    ("GEMINA_SMOKE_URL_UPLOAD", "url-upload", Smoke.UrlUploadAsync),
    ("GEMINA_SMOKE_HEBREW_FILENAME", "hebrew-filename", Smoke.HebrewFilenameAsync),
    ("GEMINA_SMOKE_SUBMIT_ONLY", "submit-only", Smoke.SubmitOnlyAsync),
    ("GEMINA_SMOKE_RESUME_NO_FILE", "resume-no-file", Smoke.ResumeNoFileAsync),
};

try
{
    var client = new GeminaClient(apiKey, baseUrl);
    var status = await client.Retrieval.RetrievalStatusAsync();
    Console.WriteLine($"retrieval status OK — indexedDocuments={status.IndexedDocuments} servedAt={status.ServedAt:O}");
    var history = await client.Chat.ListChatSessionsAsync(limit: 2);
    Console.WriteLine($"chat history OK — count={history.Count} sessions={history.Sessions.Count}");

    foreach (var (flag, name, run) in scenarios)
    {
        if (Environment.GetEnvironmentVariable(flag) == "1")
        {
            await run(client);
            Console.WriteLine($"scenario {name}: OK");
        }
    }
    return 0;
}
catch (SmokeFailure ex)
{
    Console.Error.WriteLine($"Smoke test FAILED: {ex.Message}");
    return 1;
}
catch (Exception ex)
{
    Console.Error.WriteLine($"Smoke test FAILED: {ex.GetType().Name}: {ex.Message}");
    return 1;
}

/// <summary>An assertion of this smoke did not hold.</summary>
internal sealed class SmokeFailure : Exception
{
    public SmokeFailure(string message) : base(message)
    {
    }
}

internal static class Smoke
{
    // The backend's versioned invoice sample: checked in once at the repo
    // root (testdata/) for the file scenarios, and served at SampleUrl for
    // the URL scenario.
    private const string SampleFileName = "sample-invoice-1.png";
    private const string SampleSha256 = "bc4e5b26c350c31d2c1891964205b820e2131a9ed5ad44f28b2ef936953e1dc9";
    private const string SampleUrl = "https://api.gemina.co/api/v1/users/tutorial-samples/invoice/2/sample-invoice-1.png";
    private const string SampleContentType = "image/png";

    // The sample under a non-ASCII name: the stored filename must be this exactly.
    private const string HebrewFileName = "חשבונית.png";
    private static readonly TimeSpan ResultReadInterval = TimeSpan.FromSeconds(3);
    private static readonly TimeSpan ResultReadDeadline = TimeSpan.FromSeconds(300);

    /// <summary>One file, two extraction types: each must reach the server as its own value.</summary>
    internal static async Task TwoTypesAsync(GeminaClient client)
    {
        Console.WriteLine("two-types: uploading the sample invoice (invoice_headers, invoice_line_items) ...");
        var result = await client.ProcessDocumentAsync(
            GeminaDocumentSource.FromFile(VerifiedSamplePath()),
            new List<UploadExtractionTypeEnum> { UploadExtractionTypeEnum.InvoiceHeaders, UploadExtractionTypeEnum.InvoiceLineItems });
        Console.WriteLine($"two-types: documentId={result.Meta?.DocumentId} status={result.Status}");
        CheckContentType(result);
        CheckExtractionTypes(result, ExtractionTypeModel.InvoiceHeaders, ExtractionTypeModel.InvoiceLineItems);
    }

    internal static async Task UrlUploadAsync(GeminaClient client)
    {
        Console.WriteLine($"url-upload: submitting {SampleUrl} (invoice_headers) ...");
        var result = await client.ProcessDocumentAsync(
            GeminaDocumentSource.FromUrl(SampleUrl),
            new List<UploadExtractionTypeEnum> { UploadExtractionTypeEnum.InvoiceHeaders });
        Console.WriteLine($"url-upload: documentId={result.Meta?.DocumentId} status={result.Status}");
        CheckContentType(result);
        CheckExtractionTypes(result, ExtractionTypeModel.InvoiceHeaders);
    }

    /// <summary>
    /// The stored filename is the caller's, byte for byte: through
    /// ProcessDocumentAsync (read off the terminal result), then FileTag (whose
    /// response has no original name, so the document is read back).
    /// </summary>
    internal static async Task HebrewFilenameAsync(GeminaClient client)
    {
        var directory = Directory.CreateTempSubdirectory("gemina-smoke-");
        try
        {
            var path = Path.Combine(directory.FullName, HebrewFileName);
            File.Copy(VerifiedSamplePath(), path);

            Console.WriteLine($"hebrew-filename: ProcessDocumentAsync({HebrewFileName}, [invoice_headers]) ...");
            var result = await client.ProcessDocumentAsync(
                GeminaDocumentSource.FromFile(path),
                new List<UploadExtractionTypeEnum> { UploadExtractionTypeEnum.InvoiceHeaders });
            Console.WriteLine($"hebrew-filename: documentId={result.Meta?.DocumentId} status={result.Status}");
            CheckContentType(result);
            CheckFileName("ProcessDocumentAsync result meta", result.Meta?.Filename);

            Console.WriteLine($"hebrew-filename: FileTag.TagDocumentAsync({HebrewFileName}) ...");
            FileTagResultOutDTO tagged;
            using (var file = File.OpenRead(path))
            {
                tagged = await client.FileTag.TagDocumentAsync(file);
            }
            Console.WriteLine($"hebrew-filename: tagged documentId={tagged.DocumentId}");
            var document = await client.Documents.GetDocumentAsync(tagged.DocumentId);
            CheckFileName("tagged document meta", document.Meta.Filename);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    /// <summary>
    /// SubmitDocumentAsync returns the accepted result at once; the generated
    /// result call then reads it to completion.
    /// </summary>
    internal static async Task SubmitOnlyAsync(GeminaClient client)
    {
        Console.WriteLine("submit-only: SubmitDocumentAsync(sample, [invoice_headers]) ...");
        var accepted = await client.SubmitDocumentAsync(
            GeminaDocumentSource.FromFile(VerifiedSamplePath()),
            new List<UploadExtractionTypeEnum> { UploadExtractionTypeEnum.InvoiceHeaders });
        Console.WriteLine($"submit-only: accepted status={accepted.Status} correlationId={accepted.Meta?.CorrelationId}");
        var correlationId = accepted.Meta?.CorrelationId
            ?? throw new SmokeFailure("SubmitDocumentAsync returned no meta.correlationId");

        var deadline = DateTime.UtcNow + ResultReadDeadline;
        var result = await client.Documents.GetDocumentProcessingResultByCorrelationIdAsync(correlationId);
        while (result.Status == ResponseStatus.Pending || result.Status == ResponseStatus.InProcess)
        {
            if (DateTime.UtcNow >= deadline)
            {
                throw new SmokeFailure($"result still {result.Status} after {ResultReadDeadline.TotalSeconds} s");
            }
            await Task.Delay(ResultReadInterval);
            result = await client.Documents.GetDocumentProcessingResultByCorrelationIdAsync(correlationId);
        }
        Console.WriteLine($"submit-only: documentId={result.Meta?.DocumentId} status={result.Status}");
        if (result.Meta?.CorrelationId != correlationId)
        {
            throw new SmokeFailure("result is for a different correlation id");
        }
        CheckContentType(result);
        CheckExtractionTypes(result, ExtractionTypeModel.InvoiceHeaders);
    }

    /// <summary>Resume with no file returns the seeded attempt's own correlation id.</summary>
    internal static async Task ResumeNoFileAsync(GeminaClient client)
    {
        var attempt = Environment.GetEnvironmentVariable("GEMINA_SMOKE_RESUME_ATTEMPT");
        var expected = Environment.GetEnvironmentVariable("GEMINA_SMOKE_RESUME_CORRELATION");
        if (string.IsNullOrEmpty(attempt) || string.IsNullOrEmpty(expected))
        {
            throw new SmokeFailure("resume-no-file needs GEMINA_SMOKE_RESUME_ATTEMPT and GEMINA_SMOKE_RESUME_CORRELATION");
        }
        var attemptId = Guid.Parse(attempt);
        var expectedId = Guid.Parse(expected);

        Console.WriteLine($"resume-no-file: ResumeTutorialRequestWithHttpInfoAsync({attemptId}) with no file ...");
        var response = await client.Documents.ResumeTutorialRequestWithHttpInfoAsync(attemptId);
        var correlationId = response.Data?.Meta?.CorrelationId;
        Console.WriteLine($"resume-no-file: HTTP {(int)response.StatusCode} status={response.Data?.Status} correlationId={correlationId}");
        if (correlationId != expectedId)
        {
            throw new SmokeFailure($"resume returned correlation {correlationId?.ToString() ?? "null"}, expected {expectedId}");
        }
    }

    private static void CheckFileName(string where, string fileName)
    {
        if (fileName != HebrewFileName)
        {
            throw new SmokeFailure($"{where} filename is {fileName ?? "null"}, expected {HebrewFileName}");
        }
    }

    /// <summary>The sample's path, after checking its bytes against the recorded digest.</summary>
    private static string VerifiedSamplePath()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir != null && !Directory.Exists(Path.Combine(dir.FullName, "testdata"))) dir = dir.Parent;
        if (dir == null)
        {
            throw new SmokeFailure($"no testdata directory above {AppContext.BaseDirectory}");
        }

        var path = Path.Combine(dir.FullName, "testdata", SampleFileName);
        var digest = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path))).ToLowerInvariant();
        if (digest != SampleSha256)
        {
            throw new SmokeFailure($"{path} sha256 is {digest}, expected {SampleSha256}");
        }
        return path;
    }

    private static void CheckContentType(DocumentProcessingResultOutDTO result)
    {
        var contentType = result.Meta?.ContentType;
        if (contentType != SampleContentType)
        {
            throw new SmokeFailure($"meta.contentType is {contentType ?? "null"}, expected {SampleContentType}");
        }
    }

    /// <summary>
    /// Every requested type must be named on the result: a terminal status
    /// alone would also pass if the server had kept only one of them.
    /// </summary>
    private static void CheckExtractionTypes(DocumentProcessingResultOutDTO result, params ExtractionTypeModel[] expected)
    {
        var got = (result.Data?.Extractions ?? new List<ExtractionProcessingResultOutDTO>())
            .Select(extraction => extraction.Meta.ExtractionType)
            .ToList();
        foreach (var type in expected)
        {
            if (!got.Contains(type))
            {
                throw new SmokeFailure($"result has no {type} extraction (got [{string.Join(", ", got)}])");
            }
        }
    }
}
