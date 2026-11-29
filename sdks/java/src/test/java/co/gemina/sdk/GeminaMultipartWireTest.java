package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.File;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.nio.file.Files;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Random;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import co.gemina.sdk.generated.ApiCallback;
import co.gemina.sdk.generated.ApiClient;
import co.gemina.sdk.generated.ApiException;
import co.gemina.sdk.generated.Pair;
import co.gemina.sdk.generated.ProgressRequestBody;
import co.gemina.sdk.generated.api.DocumentApi;
import co.gemina.sdk.generated.model.DocumentProcessingResultOutDTO;
import co.gemina.sdk.generated.model.ModelType;
import co.gemina.sdk.generated.model.ResponseStatus;
import co.gemina.sdk.generated.model.UploadExtractionTypeEnum;

import okhttp3.Call;
import okhttp3.Headers;
import okhttp3.MediaType;
import okhttp3.MultipartBody;
import okhttp3.OkHttpClient;
import okhttp3.RequestBody;

/**
 * Wire tests for file and URL submits: each request is captured at a local
 * server and its multipart parts (or JSON body) are checked one by one.
 *
 * <p>Regression tests failed before the fix: the generated part writer
 * JSON-encoded {@code model_type}, {@code template_id} and the booleans (so
 * the API got {@code "velox"} with the quote marks and answered 422), and a
 * plain generated {@link ApiClient} passed to
 * {@link GeminaClient#GeminaClient(ApiClient)} also sent the whole
 * {@code extraction_types} list, JSON-encoded, once per item. Guard tests pass
 * before and after.</p>
 */
class GeminaMultipartWireTest {

    private static final List<UploadExtractionTypeEnum> TWO_TYPES = Arrays.asList(
            UploadExtractionTypeEnum.INVOICE_HEADERS, UploadExtractionTypeEnum.INVOICE_LINE_ITEMS);
    private static final UUID TEMPLATE_ID = UUID.fromString("7d3f0c2e-5b8a-4c1d-9e6f-2a4b6c8d0e1f");
    private static final String EXTERNAL_ID = "invoice-42";
    private static final byte[] PNG_BYTES = {
            (byte) 0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00, (byte) 0xff
    };
    private static final String SAMPLE_URL =
            "https://api.gemina.co/api/v1/users/tutorial-samples/invoice/2/sample-invoice-1.png";

    @TempDir
    Path tempDir;

    private File invoicePng() throws IOException {
        return png("invoice.png");
    }

    private File png(String name) throws IOException {
        File file = tempDir.resolve(name).toFile();
        Files.write(file.toPath(), PNG_BYTES);
        return file;
    }

    /** Every submission field set except evaluation, includeCoordinates and endUserId. */
    private static ProcessDocumentOptions submissionOptions() {
        return ProcessDocumentOptions.builder()
                .externalId(EXTERNAL_ID)
                .modelType(ModelType.VELOX)
                .templateId(TEMPLATE_ID)
                .thinking(true)
                .correction(false)
                .sleeper(millis -> { })
                .build();
    }

    /** A plain generated client, configured the way an injecting caller would. */
    private static ApiClient plainApiClient(String baseUrl, String apiKey) {
        OkHttpClient http = new OkHttpClient.Builder()
                .addInterceptor(chain -> chain.proceed(chain.request().newBuilder()
                        .header("X-Interceptor", "seen")
                        .build()))
                .build();
        ApiClient apiClient = new ApiClient(http);
        apiClient.setBasePath(baseUrl);
        apiClient.setApiKey(apiKey);
        apiClient.addDefaultHeader("X-Default", "default-header");
        apiClient.addDefaultCookie("session", "default-cookie");
        return apiClient;
    }

    /**
     * The test standard for a file submit made with {@link #submissionOptions()}
     * and {@link #TWO_TYPES}: each part's name, value and media type.
     */
    private static void assertSubmissionForm(CaptureServer.Request request, File file) {
        MultipartForm form = MultipartForm.parse(request);

        List<MultipartForm.Part> types = form.named("extraction_types");
        assertEquals(2, types.size(), "one bare extraction_types part per value");
        assertPlainText(types.get(0), "invoice_headers");
        assertPlainText(types.get(1), "invoice_line_items");

        assertPlainText(form.single("external_id"), EXTERNAL_ID);
        assertPlainText(form.single("model_type"), "velox");
        assertPlainText(form.single("template_id"), TEMPLATE_ID.toString());
        assertPlainText(form.single("thinking"), "true");
        assertPlainText(form.single("correction"), "false");

        for (String omitted : Arrays.asList("evaluation", "include_coordinates", "end_user_id")) {
            assertTrue(form.named(omitted).isEmpty(), omitted + " was not set and must not be sent");
        }

        MultipartForm.Part filePart = form.single("file");
        assertEquals(file.getName(), filePart.utf8Filename());
        assertEquals("image/png", filePart.mediaType());
        assertArrayEquals(PNG_BYTES, filePart.body);

        assertEquals(8, form.parts().size(), "unexpected extra parts");
    }

    private static void assertPlainText(MultipartForm.Part part, String expected) {
        assertEquals(expected, part.text(), "value of part '" + part.name + "'");
        assertEquals("text/plain", part.mediaType(), "media type of part '" + part.name + "'");
    }

    private static List<String> paths(List<CaptureServer.Request> requests) {
        List<String> paths = new ArrayList<String>();
        for (CaptureServer.Request request : requests) {
            paths.add(request.method + " " + request.path);
        }
        return paths;
    }

    private static List<String> submitThenPoll(UUID correlationId) {
        return Arrays.asList(
                "POST /api/v1/documents/requests",
                "GET /api/v1/documents/results/" + correlationId);
    }

    /** Sorted form names, one per part (a repeated field appears once per part). */
    private static List<String> sortedNames(List<String> names) {
        List<String> sorted = new ArrayList<String>(names);
        Collections.sort(sorted);
        return sorted;
    }

    /**
     * Regression (fails before the fix: the values were JSON-encoded), and the
     * pin on {@link GeminaDocumentApi}'s hand-written field names: with all ten
     * fields set, every option arrives under its own name with its value, and
     * the names match what the generated request builder puts in the form, so
     * a typo or a regenerated spec can't silently drop an option.
     */
    @Test
    void regression_everyFileSubmitField_isSentUnderTheGeneratedBuildersName() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient(plainApiClient(server.url(), "injected-key"));
            File file = invoicePng();

            client.processDocument(GeminaDocumentSource.fromFile(file), TWO_TYPES,
                    ProcessDocumentOptions.builder()
                            .externalId(EXTERNAL_ID)
                            .endUserId("end-user-7")
                            .modelType(ModelType.VELOX)
                            .templateId(TEMPLATE_ID)
                            .thinking(true)
                            .correction(false)
                            .evaluation(true)
                            .includeCoordinates(false)
                            .sleeper(millis -> { })
                            .build());

            MultipartForm form = MultipartForm.parse(server.requests().get(0));
            Map<String, List<String>> sent = new TreeMap<String, List<String>>();
            List<String> sentNames = new ArrayList<String>();
            for (MultipartForm.Part part : form.parts()) {
                sentNames.add(part.name);
                if (!"file".equals(part.name)) {
                    assertEquals("text/plain", part.mediaType(), "media type of part '" + part.name + "'");
                    if (!sent.containsKey(part.name)) {
                        sent.put(part.name, new ArrayList<String>());
                    }
                    sent.get(part.name).add(part.text());
                }
            }
            Map<String, List<String>> expected = new TreeMap<String, List<String>>();
            expected.put("correction", Collections.singletonList("false"));
            expected.put("end_user_id", Collections.singletonList("end-user-7"));
            expected.put("evaluation", Collections.singletonList("true"));
            expected.put("external_id", Collections.singletonList(EXTERNAL_ID));
            expected.put("extraction_types", Arrays.asList("invoice_headers", "invoice_line_items"));
            expected.put("include_coordinates", Collections.singletonList("false"));
            expected.put("model_type", Collections.singletonList("velox"));
            expected.put("template_id", Collections.singletonList(TEMPLATE_ID.toString()));
            expected.put("thinking", Collections.singletonList("true"));
            assertEquals(expected, sent);
            assertEquals(file.getName(), form.single("file").filename);

            // The same call through the plain generated builder: its values are
            // wrong, but its part names are the spec's.
            okhttp3.Request generated = new DocumentApi(plainApiClient(server.url(), "injected-key"))
                    .createDocumentProcessingRequestCall(EXTERNAL_ID, TWO_TYPES, file, false, "end-user-7",
                            true, false, ModelType.VELOX, TEMPLATE_ID, true, null)
                    .request();
            List<String> generatedNames = new ArrayList<String>();
            for (MultipartBody.Part part : ((MultipartBody) generated.body()).parts()) {
                generatedNames.add(MultipartForm.formName(part.headers().get("Content-Disposition")));
            }
            assertEquals(sortedNames(generatedNames), sortedNames(sentNames));
        }
    }

    @Test
    void regression_defaultClient_sendsEachFormValueAsItsOwnPlainTextPart() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            File file = invoicePng();

            DocumentProcessingResultOutDTO result = client.processDocument(
                    GeminaDocumentSource.fromFile(file), TWO_TYPES, submissionOptions());

            assertEquals(ResponseStatus.SUCCESS, result.getStatus());
            List<CaptureServer.Request> requests = server.requests();
            assertEquals(submitThenPoll(correlationId), paths(requests));
            assertSubmissionForm(requests.get(0), file);
            assertEquals("test-api-key", requests.get(0).header("X-API-Key"));
        }
    }

    /** Regression: the generated part writer threw on the non-ASCII filename before sending. */
    @Test
    void regression_defaultClient_fileSubmitSendsAHebrewFilename() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            File file = png("חשבונית.png");

            client.processDocument(GeminaDocumentSource.fromFile(file), TWO_TYPES, submissionOptions());

            List<CaptureServer.Request> requests = server.requests();
            assertEquals(submitThenPoll(correlationId), paths(requests));
            assertSubmissionForm(requests.get(0), file);
        }
    }

    /**
     * Regression: with no file the form has no parts, and OkHttp refused to
     * build it ({@code IllegalStateException}) before sending. It now sends
     * the closing delimiter alone, under its own boundary.
     */
    @Test
    void regression_defaultClient_resumeWithNoFileSendsAnEmptyForm() throws Exception {
        UUID correlationId = UUID.randomUUID();
        UUID attemptId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            DocumentProcessingResultOutDTO accepted = client.documents().resumeTutorialRequest(attemptId, null);

            assertEquals(correlationId, accepted.getMeta().getCorrelationId());
            List<CaptureServer.Request> requests = server.requests();
            assertEquals(Collections.singletonList(
                    "POST /api/v1/documents/tutorials/" + attemptId + "/resume"), paths(requests));
            CaptureServer.Request request = requests.get(0);
            MultipartForm form = MultipartForm.parse(request);
            // The body's own type replaced the generated boundary-less header.
            assertEquals(Collections.singletonList("multipart/form-data; boundary=" + form.boundary()),
                    request.headers("Content-Type"));
            assertTrue(form.parts().isEmpty());
            assertArrayEquals(("--" + form.boundary() + "--\r\n").getBytes(StandardCharsets.US_ASCII),
                    request.body);
        }
    }

    /** Guard: resume with a file sends that file as its one part. */
    @Test
    void guard_defaultClient_resumeWithAFileSendsItsBytes() throws Exception {
        UUID correlationId = UUID.randomUUID();
        UUID attemptId = UUID.randomUUID();
        byte[] content = new byte[64 * 1024];
        new Random(7).nextBytes(content);
        File file = tempDir.resolve("retry.pdf").toFile();
        Files.write(file.toPath(), content);
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            client.documents().resumeTutorialRequest(attemptId, file);

            MultipartForm form = MultipartForm.parse(server.requests().get(0));
            assertEquals(1, form.parts().size(), "resume sends only the file");
            MultipartForm.Part part = form.single("file");
            assertEquals("retry.pdf", part.filename);
            assertEquals("application/pdf", part.mediaType());
            assertArrayEquals(sha256(content), sha256(part.body));
        }
    }

    private static byte[] sha256(byte[] bytes) throws NoSuchAlgorithmException {
        return MessageDigest.getInstance("SHA-256").digest(bytes);
    }

    @Test
    void regression_defaultClient_directDocumentsUploadSendsPlainTextScalars() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            File file = invoicePng();

            client.documents().uploadDocument(EXTERNAL_ID, TWO_TYPES, file,
                    false, null, null, null, ModelType.VELOX, TEMPLATE_ID, true);

            List<CaptureServer.Request> requests = server.requests();
            assertEquals(Collections.singletonList("POST /api/v1/documents/uploads"), paths(requests));
            assertSubmissionForm(requests.get(0), file);
        }
    }

    @Test
    void regression_injectedPlainApiClient_keepsItsConfigurationAndSendsTheCorrectForm() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient(plainApiClient(server.url(), "injected-key"));
            File file = invoicePng();

            client.processDocument(GeminaDocumentSource.fromFile(file), TWO_TYPES, submissionOptions());

            List<CaptureServer.Request> requests = server.requests();
            assertEquals(submitThenPoll(correlationId), paths(requests));
            assertSubmissionForm(requests.get(0), file);
            for (CaptureServer.Request request : requests) {
                String where = request.method + " " + request.path;
                assertEquals("injected-key", request.header("X-API-Key"), where);
                assertEquals("default-header", request.header("X-Default"), where);
                assertEquals(Collections.singletonList("session=default-cookie"), request.headers("Cookie"), where);
                assertEquals("seen", request.header("X-Interceptor"), where);
            }
        }
    }

    @Test
    void regression_documentsCustomBaseUrl_receivesTheSubmitAndThePolls() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer clientLevel = CaptureServer.processing(
                     correlationId, CaptureServer.successResult(correlationId));
             CaptureServer documentLevel = CaptureServer.processing(
                     correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient(plainApiClient(clientLevel.url(), "injected-key"));
            client.documents().setCustomBaseUrl(documentLevel.url());
            File file = invoicePng();

            client.processDocument(GeminaDocumentSource.fromFile(file), TWO_TYPES, submissionOptions());

            List<CaptureServer.Request> requests = documentLevel.requests();
            assertEquals(submitThenPoll(correlationId), paths(requests));
            assertSubmissionForm(requests.get(0), file);
            assertEquals("injected-key", requests.get(0).header("X-API-Key"));
            assertTrue(clientLevel.requests().isEmpty(),
                    "the client-level server got " + paths(clientLevel.requests()));
        }
    }

    @Test
    void regression_replacedDocumentsApiClient_carriesTheSubmitAndThePolls() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            // The constructor builds a GeminaApiClient; the replacement is a
            // plain generated client with another key.
            GeminaClient client = new GeminaClient("constructor-key", server.url());
            client.documents().setApiClient(plainApiClient(server.url(), "replacement-key"));
            File file = invoicePng();

            client.processDocument(GeminaDocumentSource.fromFile(file), TWO_TYPES, submissionOptions());

            List<CaptureServer.Request> requests = server.requests();
            assertEquals(submitThenPoll(correlationId), paths(requests));
            assertSubmissionForm(requests.get(0), file);
            for (CaptureServer.Request request : requests) {
                assertEquals("replacement-key", request.header("X-API-Key"), request.method + " " + request.path);
                assertEquals("seen", request.header("X-Interceptor"), request.method + " " + request.path);
            }
        }
    }

    @Test
    void regression_injectedPlainApiClient_asyncSubmitSendsTheCorrectFormAndReportsUploadProgress()
            throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient(plainApiClient(server.url(), "injected-key"));
            File file = invoicePng();
            CountDownLatch finished = new CountDownLatch(1);
            AtomicReference<DocumentProcessingResultOutDTO> accepted =
                    new AtomicReference<DocumentProcessingResultOutDTO>();
            AtomicReference<ApiException> failure = new AtomicReference<ApiException>();
            AtomicBoolean uploadDone = new AtomicBoolean();

            client.documents().createDocumentProcessingRequestAsync(EXTERNAL_ID, TWO_TYPES, file,
                    false, null, null, null, ModelType.VELOX, TEMPLATE_ID, true,
                    new ApiCallback<DocumentProcessingResultOutDTO>() {
                        @Override
                        public void onFailure(ApiException e, int statusCode,
                                Map<String, List<String>> responseHeaders) {
                            failure.set(e);
                            finished.countDown();
                        }

                        @Override
                        public void onSuccess(DocumentProcessingResultOutDTO result, int statusCode,
                                Map<String, List<String>> responseHeaders) {
                            accepted.set(result);
                            finished.countDown();
                        }

                        @Override
                        public void onUploadProgress(long bytesWritten, long contentLength, boolean done) {
                            if (done) {
                                uploadDone.set(true);
                            }
                        }

                        @Override
                        public void onDownloadProgress(long bytesRead, long contentLength, boolean done) {
                        }
                    });

            assertTrue(finished.await(10, TimeUnit.SECONDS), "the async submit never completed");
            assertEquals(null, failure.get());
            assertEquals(ResponseStatus.PENDING, accepted.get().getStatus());
            assertTrue(uploadDone.get(), "upload progress never reported done");
            List<CaptureServer.Request> requests = server.requests();
            assertEquals(Collections.singletonList("POST /api/v1/documents/requests"), paths(requests));
            assertSubmissionForm(requests.get(0), file);
            assertEquals("injected-key", requests.get(0).header("X-API-Key"));
        }
    }

    @Test
    void guard_urlSubmit_serializedJsonBodyCarriesExternalId() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            client.processDocument(GeminaDocumentSource.fromUrl(SAMPLE_URL), TWO_TYPES,
                    submissionOptions());

            List<CaptureServer.Request> requests = server.requests();
            assertEquals(Arrays.asList(
                    "POST /api/v1/documents/requests/web",
                    "GET /api/v1/documents/results/" + correlationId), paths(requests));
            JsonObject body = JsonParser.parseString(requests.get(0).bodyText()).getAsJsonObject();
            assertEquals(EXTERNAL_ID, body.get("externalId").getAsString());
            assertFalse(body.has("external_id"), "the spec's key is externalId: " + body);
            assertEquals(SAMPLE_URL, body.get("url").getAsString());
            JsonArray types = body.getAsJsonArray("extractionTypes");
            assertEquals(2, types.size());
            assertEquals("invoice_headers", types.get(0).getAsString());
            assertEquals("invoice_line_items", types.get(1).getAsString());
            assertEquals("velox", body.get("modelType").getAsString());
            assertFalse(body.get("correction").getAsBoolean());
        }
    }

    @Test
    void guard_urlSubmit_generatedExternalIdIsSerializedAsExternalId() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            client.processDocument(GeminaDocumentSource.fromUrl(SAMPLE_URL), TWO_TYPES,
                    ProcessDocumentOptions.builder().sleeper(millis -> { }).build());

            JsonObject body = JsonParser.parseString(server.requests().get(0).bodyText()).getAsJsonObject();
            UUID.fromString(body.get("externalId").getAsString());
            assertFalse(body.has("external_id"), "the spec's key is externalId: " + body);
        }
    }

    @Test
    void guard_injectedPlainApiClient_failedResultServedAs500OnFileSubmit_throwsProcessingExceptionOnce()
            throws Exception {
        UUID correlationId = UUID.randomUUID();
        String failed = "{\"status\":\"failed\",\"data\":null,\"meta\":{\"correlationId\":\"" + correlationId + "\"},"
                + "\"errors\":[{\"message\":\"processing blew up\"}]}";
        try (CaptureServer server = CaptureServer.start(
                request -> new CaptureServer.Response(500, failed))) {
            GeminaClient client = new GeminaClient(plainApiClient(server.url(), "injected-key"));

            GeminaProcessingException exception = assertThrows(GeminaProcessingException.class,
                    () -> client.processDocument(
                            GeminaDocumentSource.fromFile(invoicePng()), TWO_TYPES, submissionOptions()));

            assertEquals(ResponseStatus.FAILED, exception.getResult().getStatus());
            assertEquals(correlationId, exception.getResult().getMeta().getCorrelationId());
            assertEquals(Collections.singletonList("POST /api/v1/documents/requests"), paths(server.requests()));
        }
    }

    @Test
    void guard_injectedPlainApiClient_fieldError422OnFileSubmit_propagatesTheApiExceptionUnchanged()
            throws Exception {
        String fieldError = "{\"detail\":[{\"loc\":[\"body\",\"model_type\"],"
                + "\"msg\":\"Input should be 'gemina'\",\"type\":\"enum\"}]}";
        try (CaptureServer server = CaptureServer.start(
                request -> new CaptureServer.Response(422, fieldError))) {
            GeminaClient client = new GeminaClient(plainApiClient(server.url(), "injected-key"));

            ApiException exception = assertThrows(ApiException.class,
                    () -> client.processDocument(
                            GeminaDocumentSource.fromFile(invoicePng()), TWO_TYPES, submissionOptions()));

            assertSame(ApiException.class, exception.getClass());
            assertEquals(422, exception.getCode());
            assertEquals(fieldError, exception.getResponseBody());
            assertEquals(Collections.singletonList("POST /api/v1/documents/requests"), paths(server.requests()));
        }
    }

    // ------------------------------------------------------------------
    // Hooks of an injected client: its buildCall and its file-part writer.
    // ------------------------------------------------------------------

    private static final String NEUTRAL_FILENAME = "document.png";

    /** A file-part writer that hides the on-disk filename, as a privacy-minded caller might. */
    private static void addNeutralFilePart(MultipartBody.Builder mpBuilder, String key, File file) {
        Headers headers = Headers.of("Content-Disposition",
                "form-data; name=\"" + key + "\"; filename=\"" + NEUTRAL_FILENAME + "\"");
        mpBuilder.addPart(headers, RequestBody.create(file, MediaType.get("image/png")));
    }

    /** A GeminaApiClient whose file parts carry a neutral filename. */
    private static final class NeutralFilenameGeminaApiClient extends GeminaApiClient {
        @Override
        protected void addPartToMultiPartBuilder(MultipartBody.Builder mpBuilder, String key, File file) {
            addNeutralFilePart(mpBuilder, key, file);
        }
    }

    /** A plain generated client whose file parts carry a neutral filename. */
    private static final class NeutralFilenamePlainApiClient extends ApiClient {
        @Override
        protected void addPartToMultiPartBuilder(MultipartBody.Builder mpBuilder, String key, File file) {
            addNeutralFilePart(mpBuilder, key, file);
        }
    }

    /** A GeminaApiClient that gives every call it finalizes a short call timeout. */
    private static final class PerCallTimeoutGeminaApiClient extends GeminaApiClient {
        @Override
        public Call buildCall(String baseUrl, String path, String method, List<Pair> queryParams,
                List<Pair> collectionQueryParams, Object body, Map<String, String> headerParams,
                Map<String, String> cookieParams, Map<String, Object> formParams, String[] authNames,
                ApiCallback callback) throws ApiException {
            Call call = super.buildCall(baseUrl, path, method, queryParams, collectionQueryParams, body,
                    headerParams, cookieParams, formParams, authNames, callback);
            call.timeout().timeout(200, TimeUnit.MILLISECONDS);
            return call;
        }
    }

    @Test
    void guard_injectedGeminaApiClient_perCallTimeoutSetInBuildCallAppliesToTheFileSubmit()
            throws Exception {
        try (CaptureServer server = CaptureServer.start(request -> {
            try {
                Thread.sleep(2000); // longer than the per-call timeout
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            return new CaptureServer.Response(500, "{\"detail\":\"too late\"}");
        })) {
            GeminaApiClient apiClient = new PerCallTimeoutGeminaApiClient();
            apiClient.setBasePath(server.url());
            apiClient.setApiKey("injected-key");
            GeminaClient client = new GeminaClient(apiClient);

            ApiException exception = assertThrows(ApiException.class,
                    () -> client.processDocument(
                            GeminaDocumentSource.fromFile(invoicePng()), TWO_TYPES, submissionOptions()));

            assertTrue(exception.getCause() instanceof InterruptedIOException,
                    "expected the call timeout, got " + exception.getCause());
        }
    }

    @Test
    void regression_injectedGeminaApiClient_fileHookNamesTheFileOnDocumentAndFileTagUploads()
            throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaApiClient apiClient = new NeutralFilenameGeminaApiClient();
            apiClient.setBasePath(server.url());
            apiClient.setApiKey("injected-key");
            GeminaClient client = new GeminaClient(apiClient);
            File file = invoicePng();

            client.processDocument(GeminaDocumentSource.fromFile(file), TWO_TYPES, submissionOptions());
            assertThrows(ApiException.class, () -> client.fileTag().tagDocument(file)); // 404 at this server

            List<CaptureServer.Request> requests = server.requests();
            assertEquals(Arrays.asList(
                    "POST /api/v1/documents/requests",
                    "GET /api/v1/documents/results/" + correlationId,
                    "POST /api/v1/filetag"), paths(requests));
            assertEquals(NEUTRAL_FILENAME, MultipartForm.parse(requests.get(0)).single("file").filename);
            assertPlainText(MultipartForm.parse(requests.get(0)).single("model_type"), "velox");
            assertEquals(NEUTRAL_FILENAME, MultipartForm.parse(requests.get(2)).single("file").filename);
        }
    }

    @Test
    void regression_injectedPlainApiClient_fileHookIsKeptOnTheFileSubmit() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            ApiClient apiClient = new NeutralFilenamePlainApiClient();
            apiClient.setBasePath(server.url());
            apiClient.setApiKey("injected-key");
            GeminaClient client = new GeminaClient(apiClient);

            client.processDocument(GeminaDocumentSource.fromFile(invoicePng()), TWO_TYPES, submissionOptions());

            MultipartForm form = MultipartForm.parse(server.requests().get(0));
            MultipartForm.Part filePart = form.single("file");
            assertEquals(NEUTRAL_FILENAME, filePart.filename);
            assertArrayEquals(PNG_BYTES, filePart.body);
            List<MultipartForm.Part> types = form.named("extraction_types");
            assertEquals(2, types.size());
            assertPlainText(types.get(0), "invoice_headers");
            assertPlainText(types.get(1), "invoice_line_items");
            assertPlainText(form.single("model_type"), "velox");
            assertEquals(8, form.parts().size(), "unexpected extra parts");
        }
    }

    /** A plain client whose file hook writes the parameters as bare tokens, which RFC 7578 allows. */
    private static final class UnquotedFilePartPlainApiClient extends ApiClient {
        @Override
        protected void addPartToMultiPartBuilder(MultipartBody.Builder mpBuilder, String key, File file) {
            Headers headers = Headers.of("Content-Disposition",
                    "form-data; name=" + key + "; filename=" + file.getName());
            mpBuilder.addPart(headers, RequestBody.create(file, MediaType.get("image/png")));
        }
    }

    /** A plain client whose file hook writes no part at all. */
    private static final class NoFilePartPlainApiClient extends ApiClient {
        @Override
        protected void addPartToMultiPartBuilder(MultipartBody.Builder mpBuilder, String key, File file) {
        }
    }

    /** A plain client whose buildRequest tags the request; its interceptor turns the tag into a header. */
    private static final class TenantTaggingPlainApiClient extends ApiClient {
        TenantTaggingPlainApiClient() {
            super(new OkHttpClient.Builder()
                    .addInterceptor(chain -> {
                        Object tag = chain.request().tag();
                        return chain.proceed(tag instanceof String
                                ? chain.request().newBuilder().header("X-Tenant", (String) tag).build()
                                : chain.request());
                    })
                    .build());
        }

        @Override
        public okhttp3.Request buildRequest(String baseUrl, String path, String method, List<Pair> queryParams,
                List<Pair> collectionQueryParams, Object body, Map<String, String> headerParams,
                Map<String, String> cookieParams, Map<String, Object> formParams, String[] authNames,
                ApiCallback callback) throws ApiException {
            return super.buildRequest(baseUrl, path, method, queryParams, collectionQueryParams, body,
                    headerParams, cookieParams, formParams, authNames, callback)
                    .newBuilder().tag("tenant-7").build();
        }
    }

    /** A plain client whose own multipart writer returns a correct form inside a progress wrapper. */
    private static final class DecoratedWriterPlainApiClient extends ApiClient {
        private final GeminaApiClient writer = new GeminaApiClient();

        @Override
        public RequestBody buildRequestBodyMultipart(Map<String, Object> formParams) {
            return new ProgressRequestBody(writer.buildRequestBodyMultipart(formParams),
                    new ApiCallback<Object>() {
                        @Override
                        public void onFailure(ApiException e, int statusCode,
                                Map<String, List<String>> responseHeaders) {
                        }

                        @Override
                        public void onSuccess(Object result, int statusCode,
                                Map<String, List<String>> responseHeaders) {
                        }

                        @Override
                        public void onUploadProgress(long bytesWritten, long contentLength, boolean done) {
                        }

                        @Override
                        public void onDownloadProgress(long bytesRead, long contentLength, boolean done) {
                        }
                    });
        }
    }

    private static GeminaClient injected(ApiClient apiClient, CaptureServer server) {
        apiClient.setBasePath(server.url());
        apiClient.setApiKey("injected-key");
        return new GeminaClient(apiClient);
    }

    @Test
    void regression_injectedPlainApiClient_fileHookWithUnquotedParametersIsKept() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = injected(new UnquotedFilePartPlainApiClient(), server);
            File file = invoicePng();

            client.processDocument(GeminaDocumentSource.fromFile(file), TWO_TYPES, submissionOptions());

            assertSubmissionForm(server.requests().get(0), file);
        }
    }

    @Test
    void regression_injectedPlainApiClient_fileHookWritingNoPart_failsBeforeSending() throws Exception {
        try (CaptureServer server = CaptureServer.processing(
                UUID.randomUUID(), CaptureServer.successResult(UUID.randomUUID()))) {
            GeminaClient client = injected(new NoFilePartPlainApiClient(), server);

            GeminaException exception = assertThrows(GeminaException.class,
                    () -> client.processDocument(
                            GeminaDocumentSource.fromFile(invoicePng()), TWO_TYPES, submissionOptions()));

            assertTrue(exception.getMessage().contains("GeminaApiClient"), exception.getMessage());
            assertTrue(server.requests().isEmpty(), "nothing may be sent without the file");
        }
    }

    @Test
    void regression_injectedPlainApiClient_tagFromBuildRequestReachesItsInterceptor() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = injected(new TenantTaggingPlainApiClient(), server);
            File file = invoicePng();

            client.processDocument(GeminaDocumentSource.fromFile(file), TWO_TYPES, submissionOptions());

            List<CaptureServer.Request> requests = server.requests();
            assertEquals(submitThenPoll(correlationId), paths(requests));
            assertSubmissionForm(requests.get(0), file);
            for (CaptureServer.Request request : requests) {
                assertEquals("tenant-7", request.header("X-Tenant"), request.method + " " + request.path);
            }
        }
    }

    @Test
    void regression_injectedPlainApiClient_ownDecoratedMultipartWriterIsSentAsBuilt() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = injected(new DecoratedWriterPlainApiClient(), server);
            File file = invoicePng();

            client.processDocument(GeminaDocumentSource.fromFile(file), TWO_TYPES, submissionOptions());

            assertSubmissionForm(server.requests().get(0), file);
        }
    }

    /** The extraction_types part values a file submit sent. */
    private static List<String> extractionTypeValues(CaptureServer.Request request) {
        List<String> values = new ArrayList<String>();
        for (MultipartForm.Part part : MultipartForm.parse(request).named("extraction_types")) {
            assertEquals("text/plain", part.mediaType());
            values.add(part.text());
        }
        return values;
    }

    private static final List<UploadExtractionTypeEnum> OCR_AND_NULL =
            Arrays.asList(UploadExtractionTypeEnum.OCR, null);

    @Test
    void regression_injectedPlainApiClient_nullExtractionTypeIsSentAsAnEmptyPartNotDropped() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient(plainApiClient(server.url(), "injected-key"));

            client.processDocument(GeminaDocumentSource.fromFile(invoicePng()), OCR_AND_NULL, submissionOptions());

            assertEquals(Arrays.asList("ocr", ""), extractionTypeValues(server.requests().get(0)));
        }
    }

    @Test
    void guard_defaultClient_nullExtractionTypeIsSentAsAnEmptyPart() throws Exception {
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.processing(
                correlationId, CaptureServer.successResult(correlationId))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            client.processDocument(GeminaDocumentSource.fromFile(invoicePng()), OCR_AND_NULL, submissionOptions());

            assertEquals(Arrays.asList("ocr", ""), extractionTypeValues(server.requests().get(0)));
        }
    }
}
