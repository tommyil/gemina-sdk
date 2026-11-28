package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import co.gemina.sdk.generated.model.DocumentProcessingResultOutDTO;
import co.gemina.sdk.generated.model.ExtractionProcessingResultOutDTO;
import co.gemina.sdk.generated.model.ExtractionTypeModel;
import co.gemina.sdk.generated.model.UploadExtractionTypeEnum;

/**
 * Runs the README's Quickstart against a local capture server. Its
 * {@code main} is the {@code processDocument} call below; its display helpers
 * are copied between the README markers, and
 * {@link #readme_quickstartHelpersAreThisCopy()} fails if the two drift.
 *
 * <p>The fixtures are the ones the README has to survive: a partial result
 * whose header row has {@code values = null}, a header with a null displayed
 * field, and line items returned before the header. These are guard tests
 * for the README example, not regressions of an SDK bug.</p>
 */
class ReadmeQuickstartTest {

    // README-BEGIN
    static void printInvoice(DocumentProcessingResultOutDTO result) {
        System.out.println("status: " + result.getStatus());

        Map<String, Object> header = values(result, ExtractionTypeModel.INVOICE_HEADERS);
        if (header == null) {
            System.out.println("no invoice header in this result");
            return;
        }
        System.out.println("vendor: " + field(header, "vendorName"));
        System.out.println("total:  " + field(header, "totalAmount") + " " + field(header, "currency"));
        System.out.println("date:   " + field(header, "invoiceDate"));
    }

    // Extractions don't come back in request order: pick one by its type.
    // A partial result can carry an extraction whose values are null.
    static Map<String, Object> values(DocumentProcessingResultOutDTO result, ExtractionTypeModel type) {
        if (result.getData() == null || result.getData().getExtractions() == null) {
            return null;
        }
        for (ExtractionProcessingResultOutDTO extraction : result.getData().getExtractions()) {
            if (extraction.getMeta() != null && extraction.getMeta().getExtractionType() == type) {
                return extraction.getValues();
            }
        }
        return null;
    }

    // Each field is a map: {"value": ..., "confidence": ..., "coordinates": ...}.
    // A field, or its value, can be null.
    @SuppressWarnings("unchecked")
    static Object field(Map<String, Object> values, String name) {
        Map<String, Object> f = (Map<String, Object>) values.get(name);
        Object value = f == null ? null : f.get("value");
        return value == null ? "-" : value;
    }
    // README-END

    @TempDir
    Path tempDir;

    private static String extraction(String type, String status, String valuesJson) {
        return "{\"status\":\"" + status + "\",\"values\":" + valuesJson + ",\"meta\":{"
                + "\"extractionType\":\"" + type + "\",\"modelType\":\"velox\",\"processorClass\":\"test\","
                + "\"correction\":false,\"evaluation\":false,\"includeCoordinates\":false,\"thinking\":false,"
                + "\"purgeAt\":null,\"purgeReason\":null,\"purgedAt\":null}}";
    }

    private static String result(UUID correlationId, String status, String... extractions) {
        return "{\"status\":\"" + status + "\",\"meta\":{\"correlationId\":\"" + correlationId + "\"},"
                + "\"data\":{\"extractions\":[" + String.join(",", extractions) + "]}}";
    }

    private static final String LINE_ITEMS = extraction("invoice_line_items", "success",
            "{\"line_items\":[{\"description\":{\"value\":\"Hosting\"}}]}");

    /** The Quickstart's main against the capture server, returning what printInvoice printed. */
    private String runQuickstart(UUID correlationId, String resultJson) throws Exception {
        File invoice = tempDir.resolve("invoice.pdf").toFile();
        Files.write(invoice.toPath(), "%PDF-1.4".getBytes(StandardCharsets.US_ASCII));
        try (CaptureServer server = CaptureServer.processing(correlationId, resultJson)) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            DocumentProcessingResultOutDTO result = client.processDocument(
                    GeminaDocumentSource.fromFile(invoice),
                    Arrays.asList(UploadExtractionTypeEnum.INVOICE_HEADERS,
                            UploadExtractionTypeEnum.INVOICE_LINE_ITEMS),
                    ProcessDocumentOptions.builder().sleeper(millis -> { }).build());

            ByteArrayOutputStream printed = new ByteArrayOutputStream();
            PrintStream stdout = System.out;
            System.setOut(new PrintStream(printed, true, "UTF-8"));
            try {
                printInvoice(result);
            } finally {
                System.setOut(stdout);
            }
            return new String(printed.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    @Test
    void readme_mixedPartialResultWithNullHeaderValues_saysThereIsNoHeader() throws Exception {
        UUID correlationId = UUID.randomUUID();
        String printed = runQuickstart(correlationId, result(correlationId, "partial",
                LINE_ITEMS, extraction("invoice_headers", "failed", "null")));

        assertEquals("status: partial\nno invoice header in this result\n", printed.replace("\r\n", "\n"));
    }

    @Test
    void readme_populatedHeaderWithANullDisplayedField_printsADash() throws Exception {
        UUID correlationId = UUID.randomUUID();
        String printed = runQuickstart(correlationId, result(correlationId, "success",
                extraction("invoice_headers", "success", "{\"vendorName\":{\"value\":\"Acme Ltd\"},"
                        + "\"totalAmount\":{\"value\":1234.56},\"currency\":null,"
                        + "\"invoiceDate\":{\"value\":null}}")));

        assertEquals("status: success\nvendor: Acme Ltd\ntotal:  1234.56 -\ndate:   -\n",
                printed.replace("\r\n", "\n"));
    }

    @Test
    void readme_lineItemsBeforeTheHeader_printsTheHeaderTotal() throws Exception {
        UUID correlationId = UUID.randomUUID();
        String printed = runQuickstart(correlationId, result(correlationId, "success",
                LINE_ITEMS,
                extraction("invoice_headers", "success", "{\"vendorName\":{\"value\":\"Acme Ltd\"},"
                        + "\"totalAmount\":{\"value\":1234.56},\"currency\":{\"value\":\"EUR\"},"
                        + "\"invoiceDate\":{\"value\":\"2026-06-30\"}}")));

        assertEquals("status: success\nvendor: Acme Ltd\ntotal:  1234.56 EUR\ndate:   2026-06-30\n",
                printed.replace("\r\n", "\n"));
    }

    @Test
    void readme_quickstartHelpersAreThisCopy() throws IOException {
        List<String> readme = Files.readAllLines(Paths.get("README.md"), StandardCharsets.UTF_8);
        int from = readme.indexOf("    static void printInvoice(DocumentProcessingResultOutDTO result) {");
        assertTrue(from >= 0, "README.md has no Quickstart printInvoice helper");
        int to = from;
        while (!readme.get(to).equals("}")) { // the Quickstart class's closing brace
            to++;
        }

        List<String> source = Files.readAllLines(
                Paths.get("src/test/java/co/gemina/sdk/ReadmeQuickstartTest.java"), StandardCharsets.UTF_8);
        List<String> copy = new ArrayList<String>(source.subList(
                source.indexOf("    // README-BEGIN") + 1, source.indexOf("    // README-END")));

        assertEquals(readme.subList(from, to), copy);
    }
}
