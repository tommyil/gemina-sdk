package co.gemina.sdk.smoke;

import co.gemina.sdk.GeminaClient;
import co.gemina.sdk.GeminaDocumentSource;
import co.gemina.sdk.ProcessDocumentOptions;
import co.gemina.sdk.generated.model.ChatSessionListOutDTO;
import co.gemina.sdk.generated.model.DocumentPrimaryViewOutDTO;
import co.gemina.sdk.generated.model.DocumentProcessingResultOutDTO;
import co.gemina.sdk.generated.model.ExtractionProcessingResultOutDTO;
import co.gemina.sdk.generated.model.ExtractionTypeModel;
import co.gemina.sdk.generated.model.FileTagResultOutDTO;
import co.gemina.sdk.generated.model.ModelType;
import co.gemina.sdk.generated.model.ResponseStatus;
import co.gemina.sdk.generated.model.RetrievalStatusOutDTO;
import co.gemina.sdk.generated.model.UploadExtractionTypeEnum;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.TimeUnit;

/**
 * Live smoke check — NOT part of the published jar (test scope only).
 *
 * <p>Reads {@code GEMINA_BASE_URL} (optional, defaults to production) and
 * {@code GEMINA_API_KEY} (required), calls {@code GET /v1/retrieval/status}
 * and prints the result. Exits 1 on any failure.</p>
 *
 * <p>Opt-in, paid scenarios each UPLOAD a document and spend credits, so they
 * must never run against production by accident. Enable them explicitly
 * against a staging key that has credits by setting a flag to {@code 1}
 * ({@code tools/smoke.py} lists them): {@code GEMINA_SMOKE_TWO_TYPES},
 * {@code GEMINA_SMOKE_URL_UPLOAD}, {@code GEMINA_SMOKE_MODEL_TYPE},
 * {@code GEMINA_SMOKE_HEBREW_FILENAME}, {@code GEMINA_SMOKE_SUBMIT_ONLY} and
 * {@code GEMINA_SMOKE_RESUME_NO_FILE} (which also needs
 * {@code GEMINA_SMOKE_RESUME_ATTEMPT} and {@code GEMINA_SMOKE_RESUME_CORRELATION}).</p>
 *
 * <p>The Hebrew-filename scenario needs a UTF-8 locale: Java encodes file
 * names with the locale's charset ({@code sun.jnu.encoding}). The smoke
 * image sets one; a native run needs {@code LANG=C.UTF-8} or similar.</p>
 *
 * <pre>
 * GEMINA_BASE_URL=https://api.staging.gemina.co GEMINA_API_KEY=... \
 *   mvn -Psmoke -DskipTests test-compile exec:java
 * </pre>
 */
public final class Smoke {

    // The backend's versioned invoice sample: checked in once at the repo
    // root (testdata/) for the file scenarios, and served at SAMPLE_URL for
    // the URL scenario.
    private static final String SAMPLE_FILE_NAME = "sample-invoice-1.png";
    private static final String SAMPLE_SHA256 = "bc4e5b26c350c31d2c1891964205b820e2131a9ed5ad44f28b2ef936953e1dc9";
    private static final String SAMPLE_URL =
            "https://api.gemina.co/api/v1/users/tutorial-samples/invoice/2/sample-invoice-1.png";
    private static final String SAMPLE_CONTENT_TYPE = "image/png";
    // The sample under a non-ASCII name: the stored filename must be this exactly.
    private static final String HEBREW_FILE_NAME = "\u05d7\u05e9\u05d1\u05d5\u05e0\u05d9\u05ea.png";
    // FileTag answers within 60 s; OkHttp's default read timeout is 10 s.
    private static final int READ_TIMEOUT_MILLIS = 120_000;
    private static final long RESULT_READ_INTERVAL_MILLIS = 3_000;
    private static final long RESULT_READ_DEADLINE_MILLIS = 300_000;

    /** An assertion of this smoke did not hold. */
    private static final class SmokeFailure extends Exception {
        SmokeFailure(String message) {
            super(message);
        }
    }

    /** One opt-in scenario; may throw the SDK's checked exceptions. */
    private interface Scenario {
        void run(GeminaClient client) throws Exception;
    }

    private Smoke() {
    }

    public static void main(String[] args) {
        String baseUrl = System.getenv("GEMINA_BASE_URL");
        String apiKey = System.getenv("GEMINA_API_KEY");
        if (apiKey == null || apiKey.isEmpty()) {
            System.err.println("Smoke FAILED: GEMINA_API_KEY environment variable is not set");
            System.exit(1);
        }
        try {
            GeminaClient client = (baseUrl == null || baseUrl.isEmpty())
                    ? new GeminaClient(apiKey)
                    : new GeminaClient(apiKey, baseUrl);
            client.getApiClient().setReadTimeout(READ_TIMEOUT_MILLIS);
            RetrievalStatusOutDTO status = client.retrieval().retrievalStatus();
            System.out.println("Smoke OK: retrievalStatus() -> indexedDocuments="
                    + status.getIndexedDocuments() + ", servedAt=" + status.getServedAt());
            ChatSessionListOutDTO history = client.chat().listChatSessions(null, 2, null, null, null);
            System.out.println("Smoke OK: listChatSessions() -> count=" + history.getCount()
                    + ", sessions=" + history.getSessions().size());

            runIfRequested("GEMINA_SMOKE_TWO_TYPES", "two-types", Smoke::twoTypes, client);
            runIfRequested("GEMINA_SMOKE_URL_UPLOAD", "url-upload", Smoke::urlUpload, client);
            runIfRequested("GEMINA_SMOKE_MODEL_TYPE", "model-type", Smoke::modelType, client);
            runIfRequested("GEMINA_SMOKE_HEBREW_FILENAME", "hebrew-filename", Smoke::hebrewFilename, client);
            runIfRequested("GEMINA_SMOKE_SUBMIT_ONLY", "submit-only", Smoke::submitOnly, client);
            runIfRequested("GEMINA_SMOKE_RESUME_NO_FILE", "resume-no-file", Smoke::resumeNoFile, client);
        } catch (SmokeFailure e) {
            System.err.println("Smoke FAILED: " + e.getMessage());
            System.exit(1);
        } catch (Exception e) {
            System.err.println("Smoke FAILED: " + e);
            e.printStackTrace();
            System.exit(1);
        }
    }

    private static void runIfRequested(String flag, String name, Scenario scenario, GeminaClient client)
            throws Exception {
        if ("1".equals(System.getenv(flag))) {
            scenario.run(client);
            System.out.println("scenario " + name + ": OK");
        }
    }

    /** One file, two extraction types: each must reach the server as its own value. */
    private static void twoTypes(GeminaClient client) throws Exception {
        System.out.println("two-types: uploading the sample invoice (invoice_headers, invoice_line_items) ...");
        DocumentProcessingResultOutDTO result = client.processDocument(
                GeminaDocumentSource.fromFile(verifiedSample()),
                Arrays.asList(UploadExtractionTypeEnum.INVOICE_HEADERS, UploadExtractionTypeEnum.INVOICE_LINE_ITEMS));
        System.out.println("two-types: documentId=" + documentId(result) + " status=" + result.getStatus());
        checkContentType(result);
        checkExtractionTypes(result, ExtractionTypeModel.INVOICE_HEADERS, ExtractionTypeModel.INVOICE_LINE_ITEMS);
    }

    private static void urlUpload(GeminaClient client) throws Exception {
        System.out.println("url-upload: submitting " + SAMPLE_URL + " (invoice_headers) ...");
        DocumentProcessingResultOutDTO result = client.processDocument(
                GeminaDocumentSource.fromUrl(SAMPLE_URL),
                Collections.singletonList(UploadExtractionTypeEnum.INVOICE_HEADERS));
        System.out.println("url-upload: documentId=" + documentId(result) + " status=" + result.getStatus());
        checkContentType(result);
        checkExtractionTypes(result, ExtractionTypeModel.INVOICE_HEADERS);
    }

    /** A file upload with a model type: the scalar must reach the server as plain text. */
    private static void modelType(GeminaClient client) throws Exception {
        System.out.println("model-type: uploading the sample invoice (invoice_headers, velox) ...");
        DocumentProcessingResultOutDTO result = client.processDocument(
                GeminaDocumentSource.fromFile(verifiedSample()),
                Collections.singletonList(UploadExtractionTypeEnum.INVOICE_HEADERS),
                ProcessDocumentOptions.builder().modelType(ModelType.VELOX).build());
        System.out.println("model-type: documentId=" + documentId(result) + " status=" + result.getStatus());
        checkContentType(result);
        checkExtractionTypes(result, ExtractionTypeModel.INVOICE_HEADERS);
        for (ExtractionProcessingResultOutDTO extraction : extractions(result)) {
            ModelType used = extraction.getMeta().getModelType();
            if (used != ModelType.VELOX) {
                throw new SmokeFailure("extraction " + extraction.getMeta().getExtractionType()
                        + " ran on model " + used + ", expected " + ModelType.VELOX);
            }
        }
    }

    /**
     * The stored filename is the caller's, byte for byte: through
     * processDocument (read off the terminal result), then FileTag (whose
     * response has no original name, so the document is read back).
     */
    private static void hebrewFilename(GeminaClient client) throws Exception {
        String encoding = System.getProperty("sun.jnu.encoding");
        if (!"UTF-8".equalsIgnoreCase(encoding)) {
            throw new SmokeFailure("hebrew-filename needs a UTF-8 locale for file names (sun.jnu.encoding is "
                    + encoding + "); set LANG=C.UTF-8");
        }
        try (TempCopy copy = new TempCopy(HEBREW_FILE_NAME)) {
            File file = Files.copy(verifiedSample().toPath(), copy.file).toFile();

            System.out.println("hebrew-filename: processDocument(" + HEBREW_FILE_NAME + ", [invoice_headers]) ...");
            DocumentProcessingResultOutDTO result = client.processDocument(
                    GeminaDocumentSource.fromFile(file),
                    Collections.singletonList(UploadExtractionTypeEnum.INVOICE_HEADERS));
            System.out.println("hebrew-filename: documentId=" + documentId(result) + " status=" + result.getStatus());
            checkContentType(result);
            checkFileName("processDocument result meta", result.getMeta() != null ? result.getMeta().getFilename() : null);

            System.out.println("hebrew-filename: fileTag().tagDocument(" + HEBREW_FILE_NAME + ") ...");
            FileTagResultOutDTO tagged = client.fileTag().tagDocument(file);
            System.out.println("hebrew-filename: tagged documentId=" + tagged.getDocumentId());
            DocumentPrimaryViewOutDTO document = client.documents().getDocument(tagged.getDocumentId());
            checkFileName("tagged document meta", document.getMeta().getFilename());
        }
    }

    /**
     * A file path in a new temporary directory, both deleted on close. As a
     * try-with-resources resource, a cleanup failure after a scenario failure
     * is attached to it as suppressed rather than replacing it.
     */
    private static final class TempCopy implements AutoCloseable {
        private final Path directory;
        final Path file;

        TempCopy(String name) throws IOException {
            directory = Files.createTempDirectory("gemina-smoke-");
            file = directory.resolve(name);
        }

        @Override
        public void close() throws IOException {
            Files.deleteIfExists(file);
            Files.delete(directory);
        }
    }

    /**
     * submitDocument returns the accepted result at once; the generated result
     * call then reads it to completion.
     */
    private static void submitOnly(GeminaClient client) throws Exception {
        System.out.println("submit-only: submitDocument(sample, [invoice_headers]) ...");
        DocumentProcessingResultOutDTO accepted = client.submitDocument(
                GeminaDocumentSource.fromFile(verifiedSample()),
                Collections.singletonList(UploadExtractionTypeEnum.INVOICE_HEADERS));
        UUID correlationId = accepted.getMeta() != null ? accepted.getMeta().getCorrelationId() : null;
        System.out.println("submit-only: accepted status=" + accepted.getStatus() + " correlationId=" + correlationId);
        if (correlationId == null) {
            throw new SmokeFailure("submitDocument returned no meta.correlationId");
        }

        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(RESULT_READ_DEADLINE_MILLIS);
        DocumentProcessingResultOutDTO result = client.documents().getDocumentProcessingResultByCorrelationId(correlationId);
        while (result.getStatus() == ResponseStatus.PENDING || result.getStatus() == ResponseStatus.IN_PROCESS) {
            if (System.nanoTime() - deadline >= 0) {
                throw new SmokeFailure("result still " + result.getStatus() + " after "
                        + RESULT_READ_DEADLINE_MILLIS / 1000 + " s");
            }
            Thread.sleep(RESULT_READ_INTERVAL_MILLIS);
            result = client.documents().getDocumentProcessingResultByCorrelationId(correlationId);
        }
        System.out.println("submit-only: documentId=" + documentId(result) + " status=" + result.getStatus());
        if (result.getMeta() == null || !correlationId.equals(result.getMeta().getCorrelationId())) {
            throw new SmokeFailure("result is for a different correlation id");
        }
        checkContentType(result);
        checkExtractionTypes(result, ExtractionTypeModel.INVOICE_HEADERS);
    }

    /** Resume with no file returns the seeded attempt's own correlation id. */
    private static void resumeNoFile(GeminaClient client) throws Exception {
        String attempt = System.getenv("GEMINA_SMOKE_RESUME_ATTEMPT");
        String expected = System.getenv("GEMINA_SMOKE_RESUME_CORRELATION");
        if (attempt == null || attempt.isEmpty() || expected == null || expected.isEmpty()) {
            throw new SmokeFailure("resume-no-file needs GEMINA_SMOKE_RESUME_ATTEMPT and GEMINA_SMOKE_RESUME_CORRELATION");
        }
        UUID attemptId = UUID.fromString(attempt);
        UUID expectedId = UUID.fromString(expected);

        System.out.println("resume-no-file: resumeTutorialRequest(" + attemptId + ", null) with no file ...");
        DocumentProcessingResultOutDTO result = client.documents().resumeTutorialRequest(attemptId, null);
        UUID correlationId = result.getMeta() != null ? result.getMeta().getCorrelationId() : null;
        System.out.println("resume-no-file: status=" + result.getStatus() + " correlationId=" + correlationId);
        if (!expectedId.equals(correlationId)) {
            throw new SmokeFailure("resume returned correlation " + correlationId + ", expected " + expectedId);
        }
    }

    private static void checkFileName(String where, String fileName) throws SmokeFailure {
        if (!HEBREW_FILE_NAME.equals(fileName)) {
            throw new SmokeFailure(where + " filename is " + fileName + ", expected " + HEBREW_FILE_NAME);
        }
    }

    /** The sample file, after checking its bytes against the recorded digest. */
    private static File verifiedSample() throws IOException, NoSuchAlgorithmException, SmokeFailure {
        Path dir = Paths.get("").toAbsolutePath();
        while (dir != null && !Files.isDirectory(dir.resolve("testdata"))) {
            dir = dir.getParent();
        }
        if (dir == null) {
            throw new SmokeFailure("no testdata directory above " + Paths.get("").toAbsolutePath());
        }
        Path path = dir.resolve("testdata").resolve(SAMPLE_FILE_NAME);
        byte[] hash = MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(path));
        StringBuilder digest = new StringBuilder();
        for (byte b : hash) {
            digest.append(String.format("%02x", b));
        }
        if (!SAMPLE_SHA256.equals(digest.toString())) {
            throw new SmokeFailure(path + " sha256 is " + digest + ", expected " + SAMPLE_SHA256);
        }
        return path.toFile();
    }

    private static UUID documentId(DocumentProcessingResultOutDTO result) {
        return result.getMeta() != null ? result.getMeta().getDocumentId() : null;
    }

    private static List<ExtractionProcessingResultOutDTO> extractions(DocumentProcessingResultOutDTO result) {
        if (result.getData() == null || result.getData().getExtractions() == null) {
            return Collections.emptyList();
        }
        return result.getData().getExtractions();
    }

    private static void checkContentType(DocumentProcessingResultOutDTO result) throws SmokeFailure {
        String contentType = result.getMeta() != null ? result.getMeta().getContentType() : null;
        if (!SAMPLE_CONTENT_TYPE.equals(contentType)) {
            throw new SmokeFailure("meta.contentType is " + contentType + ", expected " + SAMPLE_CONTENT_TYPE);
        }
    }

    /**
     * Every requested type must be named on the result: a terminal status
     * alone would also pass if the server had kept only one of them.
     */
    private static void checkExtractionTypes(DocumentProcessingResultOutDTO result, ExtractionTypeModel... expected)
            throws SmokeFailure {
        List<ExtractionTypeModel> got = new ArrayList<>();
        for (ExtractionProcessingResultOutDTO extraction : extractions(result)) {
            got.add(extraction.getMeta().getExtractionType());
        }
        for (ExtractionTypeModel type : expected) {
            if (!got.contains(type)) {
                throw new SmokeFailure("result has no " + type + " extraction (got " + got + ")");
            }
        }
    }
}
