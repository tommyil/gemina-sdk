// Live smoke test: calls GET /v1/retrieval/status with a real API key.
// Usage: GEMINA_BASE_URL=... GEMINA_API_KEY=... dotnet run --project smoke
//
// Opt-in, paid scenarios: each UPLOADS a document and spends credits, so it
// must never run against production by accident. Enable them explicitly
// against a staging key that has credits (tools/smoke.py lists the flags).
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
        if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable(flag)))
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
