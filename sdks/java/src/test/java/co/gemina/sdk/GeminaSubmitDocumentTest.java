package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import com.google.gson.JsonParseException;

import co.gemina.sdk.generated.ApiCallback;
import co.gemina.sdk.generated.ApiException;
import co.gemina.sdk.generated.api.DocumentApi;
import co.gemina.sdk.generated.model.DocumentProcessingResultOutDTO;
import co.gemina.sdk.generated.model.ModelType;
import co.gemina.sdk.generated.model.ResponseStatus;
import co.gemina.sdk.generated.model.UploadExtractionTypeEnum;
import co.gemina.sdk.generated.model.WebDocumentUploadInDTO;

import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.Request;
import okhttp3.Response;
import okio.Timeout;

/**
 * Contract §4 #9: {@link GeminaClient#submitDocument} against the API's own
 * bodies, on the wire. "New" tests cover behaviour submitDocument adds and fail
 * without it (the method does not exist before 0.18.0). "Guard" tests pin what
 * processDocument's submit already did; they can only run once the method
 * exists.
 */
class GeminaSubmitDocumentTest {

    private static final List<UploadExtractionTypeEnum> TYPES =
            Collections.singletonList(UploadExtractionTypeEnum.INVOICE_HEADERS);
    private static final UUID ACCEPTED_CORRELATION_ID = UUID.fromString("0b7c2a4e-58f1-4d0c-9a6e-2f4d8c1b3e57");
    private static final String ATTEMPT_ID = "6f1e9d2c-3b4a-4e5f-8a7b-9c0d1e2f3a4b";
    private static final String SAMPLE_URL = "https://files.example.test/invoice.png";
    private static final byte[] PNG_BYTES = {
            (byte) 0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00, (byte) 0xff
    };

    /** The API's accepted submit body ({@code build_document_processing_accepted_response}). */
    private static final String ACCEPTED_BODY = "{\"status\":\"in_process\",\"data\":null,\"errors\":[],"
            + "\"meta\":{\"correlationId\":\"" + ACCEPTED_CORRELATION_ID + "\",\"externalId\":\"" + ATTEMPT_ID + "\"}}";
    private static final String ACCEPTED_META = "{\"correlationId\":\"" + ACCEPTED_CORRELATION_ID + "\"}";

    @TempDir
    Path tempDir;

    /** The API's failed envelope ({@code build_error_response}); {@code meta} is raw JSON. */
    private static String failedEnvelope(String errorCode, String description, String meta) {
        return "{\"status\":\"failed\",\"data\":null,\"meta\":" + meta + ",\"errors\":[{\"error_code\":\""
                + errorCode + "\",\"description\":\"" + description + "\"}]}";
    }

    /** The outcome of one submitDocument: its result, or what it threw. */
    private static final class Outcome {
        final DocumentProcessingResultOutDTO result;
        final Throwable error;
        final List<CaptureServer.Request> requests;

        Outcome(DocumentProcessingResultOutDTO result, Throwable error, List<CaptureServer.Request> requests) {
            this.result = result;
            this.error = error;
            this.requests = requests;
        }
    }

    private GeminaDocumentSource source(boolean url) throws IOException {
        if (url) {
            return GeminaDocumentSource.fromUrl(SAMPLE_URL);
        }
        File file = tempDir.resolve("invoice.png").toFile();
        Files.write(file.toPath(), PNG_BYTES);
        return GeminaDocumentSource.fromFile(file);
    }

    private Outcome submit(int status, String body, boolean url, List<UploadExtractionTypeEnum> types,
            ProcessDocumentOptions options) throws IOException {
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(status, body))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            DocumentProcessingResultOutDTO result = null;
            Throwable error = null;
            try {
                result = client.submitDocument(source(url), types, options);
            } catch (ApiException | RuntimeException thrown) {
                error = thrown; // the test asserts on whatever was thrown
            }
            return new Outcome(result, error, server.requests());
        }
    }

    private Outcome submit(int status, String body) throws IOException {
        return submit(status, body, false, TYPES, null);
    }

    private Outcome submit(int status, String body, boolean url) throws IOException {
        return submit(status, body, url, TYPES, null);
    }

    /** The malformed-response GeminaException with this response, not the processing error. */
    private static GeminaException assertMalformed(Outcome outcome, int status, String body) {
        assertInstanceOf(GeminaException.class, outcome.error);
        assertEquals(GeminaException.class, outcome.error.getClass(), "must not be the processing error");
        GeminaException error = (GeminaException) outcome.error;
        assertTrue(error.getMessage().startsWith("Malformed server response"), error.getMessage());
        assertEquals(Integer.valueOf(status), error.getHttpStatus());
        assertEquals(body, error.getResponseBody());
        return error;
    }

    private static GeminaProcessingException processingError(Outcome outcome) {
        return assertInstanceOf(GeminaProcessingException.class, outcome.error);
    }

    private static ApiException nativeError(Outcome outcome) {
        return assertInstanceOf(ApiException.class, outcome.error);
    }

    @Test
    void new_acceptedBodyIsReturnedAfterExactlyTheSubmitPost() throws Exception {
        Outcome outcome = submit(202, ACCEPTED_BODY);

        assertNull(outcome.error);
        assertEquals(ResponseStatus.IN_PROCESS, outcome.result.getStatus());
        assertEquals(ACCEPTED_CORRELATION_ID, outcome.result.getMeta().getCorrelationId());
        assertEquals(1, outcome.requests.size());
        assertEquals("POST", outcome.requests.get(0).method);
        assertEquals("/api/v1/documents/requests", outcome.requests.get(0).path);
    }

    @Test
    void new_sendsTheExactExternalIdTypesEndUserTemplateAndAllSettings() throws Exception {
        UUID templateId = UUID.fromString("3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f");
        Outcome outcome = submit(202, ACCEPTED_BODY, false,
                Arrays.asList(UploadExtractionTypeEnum.CUSTOM_TEMPLATE, UploadExtractionTypeEnum.INVOICE_HEADERS),
                ProcessDocumentOptions.builder()
                        .externalId(ATTEMPT_ID)
                        .endUserId("end-user-7")
                        .templateId(templateId)
                        .modelType(ModelType.INVICTUS)
                        .thinking(true)
                        .evaluation(false)
                        .correction(true)
                        .includeCoordinates(false)
                        .build());

        MultipartForm form = MultipartForm.parse(outcome.requests.get(0));
        List<String> types = new ArrayList<String>();
        for (MultipartForm.Part part : form.named("extraction_types")) {
            types.add(text(part));
        }
        assertEquals(Arrays.asList("custom_template", "invoice_headers"), types);
        assertEquals(ATTEMPT_ID, text(form.single("external_id")));
        assertEquals("end-user-7", text(form.single("end_user_id")));
        assertEquals(templateId.toString(), text(form.single("template_id")));
        assertEquals("invictus", text(form.single("model_type")));
        assertEquals("true", text(form.single("thinking")));
        assertEquals("false", text(form.single("evaluation")));
        assertEquals("true", text(form.single("correction")));
        assertEquals("false", text(form.single("include_coordinates")));
        MultipartForm.Part file = form.single("file");
        assertEquals("invoice.png", file.utf8Filename());
        assertArrayEquals(PNG_BYTES, file.body);
    }

    private static String text(MultipartForm.Part part) {
        return new String(part.body, StandardCharsets.UTF_8);
    }

    @Test
    void new_urlSourceGoesToTheWebRouteOnce() throws Exception {
        Outcome outcome = submit(202, ACCEPTED_BODY, true, TYPES,
                ProcessDocumentOptions.builder().externalId(ATTEMPT_ID).build());

        assertEquals(ACCEPTED_CORRELATION_ID, outcome.result.getMeta().getCorrelationId());
        assertEquals(1, outcome.requests.size());
        assertEquals("/api/v1/documents/requests/web", outcome.requests.get(0).path);
        assertTrue(outcome.requests.get(0).bodyText().contains("\"externalId\":\"" + ATTEMPT_ID + "\""));
    }

    @Test
    void new_emptyTypeListIsRejectedBeforeAnyRequest() throws Exception {
        Outcome outcome = submit(202, ACCEPTED_BODY, false, Collections.<UploadExtractionTypeEnum>emptyList(), null);

        assertInstanceOf(IllegalArgumentException.class, outcome.error);
        assertTrue(outcome.requests.isEmpty());
    }

    @Test
    void new_nonTerminalWithoutCorrelationIdIsMalformed() throws Exception {
        String body = "{\"status\":\"in_process\",\"data\":null,\"meta\":{}}";
        assertMalformed(submit(202, body), 202, body);
    }

    @Test
    void new_terminalSuccessWithoutCorrelationIdIsReturned() throws Exception {
        Outcome outcome = submit(200, "{\"status\":\"success\",\"data\":null,\"meta\":{}}");
        assertEquals(ResponseStatus.SUCCESS, outcome.result.getStatus());
    }

    @Test
    void new_unknownStatusIsReturnedWithACorrelationIdAndMalformedWithout() throws Exception {
        Outcome withId = submit(202, "{\"status\":\"queued_for_review\",\"data\":null,\"meta\":" + ACCEPTED_META + "}");
        String withoutId = "{\"status\":\"queued_for_review\",\"data\":null,\"meta\":{}}";

        assertEquals(ResponseStatus.UNKNOWN_DEFAULT_OPEN_API, withId.result.getStatus());
        assertEquals(ACCEPTED_CORRELATION_ID, withId.result.getMeta().getCorrelationId());
        assertMalformed(submit(202, withoutId), 202, withoutId);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void new_200FailedRaisesTheProcessingErrorWithItsResponse(boolean url) throws Exception {
        String body = failedEnvelope("PROCESSING_ERROR", "unreadable document", ACCEPTED_META);
        GeminaProcessingException error = processingError(submit(200, body, url));

        assertEquals(Integer.valueOf(200), error.getHttpStatus());
        assertEquals(body, error.getResponseBody());
        assertEquals("PROCESSING_ERROR", error.getResult().getErrors().get(0).get("error_code"));
    }

    @Test
    void new_409And500WithTheSameCorrelationIdDifferByErrorCode() throws Exception {
        GeminaProcessingException conflict = processingError(
                submit(409, failedEnvelope("CONFLICT_ERROR", "This attempt was already submitted", ACCEPTED_META)));
        GeminaProcessingException server = processingError(
                submit(500, failedEnvelope("INTERNAL_ERROR", "Extraction engine unavailable", ACCEPTED_META)));

        Map<String, Object> conflictEntry = conflict.getResult().getErrors().get(0);
        Map<String, Object> serverEntry = server.getResult().getErrors().get(0);
        assertEquals("CONFLICT_ERROR", conflictEntry.get("error_code"));
        assertEquals("INTERNAL_ERROR", serverEntry.get("error_code"));
        assertEquals("This attempt was already submitted", conflictEntry.get("description"));
        assertEquals("Extraction engine unavailable", serverEntry.get("description"));
        assertEquals(ACCEPTED_CORRELATION_ID, conflict.getResult().getMeta().getCorrelationId());
        assertEquals(ACCEPTED_CORRELATION_ID, server.getResult().getMeta().getCorrelationId());
        assertEquals(Arrays.asList(409, 500), Arrays.asList(conflict.getHttpStatus(), server.getHttpStatus()));
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void new_409WithDataAndMetaNullRaisesTheProcessingError(boolean url) throws Exception {
        // Regression: the mapper parsed the body with the generated model,
        // whose validator calls getAsJsonObject() on the null meta, so the
        // API's 409 envelope (a guided upload with the wrong types) stayed an ApiException.
        String body = failedEnvelope("CONFLICT_ERROR", "extraction types do not match the guide", "null");
        GeminaProcessingException error = processingError(submit(409, body, url));

        assertEquals(Integer.valueOf(409), error.getHttpStatus());
        assertEquals(body, error.getResponseBody());
        assertEquals(ResponseStatus.FAILED, error.getResult().getStatus());
        assertNull(error.getResult().getData());
        assertNull(error.getResult().getMeta().getCorrelationId());
        assertEquals(1, error.getResult().getErrors().size());
        assertEquals("CONFLICT_ERROR", error.getResult().getErrors().get(0).get("error_code"));
        assertEquals("extraction types do not match the guide", error.getResult().getErrors().get(0).get("description"));
    }

    @Test
    void new_failedEnvelopeWithoutADataKeyHasATypedResult() throws Exception {
        String body = "{\"status\":\"failed\",\"meta\":{},\"errors\":[{\"description\":\"failed\"}]}";
        GeminaProcessingException error = processingError(submit(500, body));

        assertNull(error.getResult().getData());
        assertEquals("failed", error.getResult().getErrors().get(0).get("description"));
        assertEquals(body, error.getResponseBody());
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void new_nonUuidCorrelationIdIsMalformedNotAModelError(boolean url) throws Exception {
        String body = failedEnvelope("INTERNAL_ERROR", "boom", "{\"correlationId\":\"not-a-uuid\"}");
        GeminaException error = assertMalformed(submit(500, body, url), 500, body);
        assertInstanceOf(JsonParseException.class, error.getCause());
    }

    @Test
    void new_2xxResultTheModelRejectsIsMalformed() throws Exception {
        String body = "{\"status\":\"in_process\",\"data\":null,\"meta\":null}";
        assertMalformed(submit(202, body), 202, body);
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void guard_fastApi422DetailKeepsTheApiException(boolean url) throws Exception {
        String body = "{\"detail\":[{\"loc\":[\"body\",\"extraction_types\",0],\"msg\":\"bad\",\"type\":\"enum\"}]}";
        ApiException error = nativeError(submit(422, body, url));
        assertEquals(422, error.getCode());
        assertEquals(body, error.getResponseBody());
        assertEquals(Collections.singletonList("application/json"), error.getResponseHeaders().get("content-type"));
    }

    @ParameterizedTest
    @ValueSource(strings = {
            "{\"status\":\"failed\",\"errors\":{}}",
            "{\"status\":\"failed\",\"errors\":[\"upstream unavailable\"]}"})
    void new_500FailedWithoutAnErrorsListOfObjectsKeepsTheApiException(String body) throws Exception {
        ApiException error = nativeError(submit(500, body));
        assertEquals(500, error.getCode());
        assertEquals(body, error.getResponseBody());
    }

    @Test
    void new_200FailedWithStringErrorsIsMalformed() throws Exception {
        String body = "{\"status\":\"failed\",\"data\":null,\"meta\":{},\"errors\":[\"upstream unavailable\"]}";
        assertMalformed(submit(200, body), 200, body);
    }

    @Test
    void new_2xxBodyThatIsNotAJsonObjectIsMalformed() throws Exception {
        assertMalformed(submit(200, "<html>gateway</html>"), 200, "<html>gateway</html>");
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void guard_307WithoutLocationRaisesTheApiException(boolean url) throws Exception {
        assertEquals(307, nativeError(submit(307, "", url)).getCode());
    }

    @Test
    void new_failureWithoutADescriptionExposesItsStatusAndExactBody() throws Exception {
        // Spacing and key order as sent, so only the raw text can match.
        String body500 = "{ \"status\": \"failed\", \"errors\": [ { \"error_code\": \"INTERNAL_ERROR\" } ], \"meta\": null }";
        String body200 = "{\"errors\":[{}],\"status\":\"failed\",\"data\":null}";
        GeminaProcessingException on500 = processingError(submit(500, body500));
        GeminaProcessingException on200 = processingError(submit(200, body200));

        assertEquals(Integer.valueOf(500), on500.getHttpStatus());
        assertEquals(body500, on500.getResponseBody());
        assertEquals(Integer.valueOf(200), on200.getHttpStatus());
        assertEquals(body200, on200.getResponseBody());
    }

    @Test
    void new_overlappingSubmitsOnOneClientEachKeepTheirOwnStatusAndBody() throws Exception {
        String held = failedEnvelope("PROCESSING_ERROR", "first", ACCEPTED_META);
        String quick = failedEnvelope("INTERNAL_ERROR", "second", "null");
        CountDownLatch firstArrived = new CountDownLatch(1);
        CountDownLatch release = new CountDownLatch(1);

        try (CaptureServer server = CaptureServer.start(request -> request.bodyText().contains("/first.pdf")
                ? new CaptureServer.Response(200, held)
                : new CaptureServer.Response(202, quick))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            // The first submit's response has arrived and is held before the
            // helper reads it into its error, while the second completes.
            client.setDocumentsApi(new DocumentApi(client.getApiClient()) {
                @Override
                public Call createWebDocumentProcessingRequestCall(WebDocumentUploadInDTO body,
                        ApiCallback callback) throws ApiException {
                    Call call = super.createWebDocumentProcessingRequestCall(body, callback);
                    return body.getUrl().toString().endsWith("/first.pdf")
                            ? new HeldCall(call, firstArrived, release)
                            : call;
                }
            });

            ExecutorService executor = Executors.newSingleThreadExecutor();
            try {
                Future<Throwable> first = executor.submit(() -> thrownBy(() -> client.submitDocument(
                        GeminaDocumentSource.fromUrl("https://files.example.test/first.pdf"), TYPES)));
                assertTrue(firstArrived.await(10, TimeUnit.SECONDS), "the first response never arrived");
                Throwable second = thrownBy(() -> client.submitDocument(
                        GeminaDocumentSource.fromUrl("https://files.example.test/second.pdf"), TYPES));
                release.countDown();
                Throwable firstError = first.get(10, TimeUnit.SECONDS);

                GeminaProcessingException secondError = assertInstanceOf(GeminaProcessingException.class, second);
                assertEquals(Integer.valueOf(202), secondError.getHttpStatus());
                assertEquals(quick, secondError.getResponseBody());
                assertNull(secondError.getResult().getMeta().getCorrelationId());
                GeminaProcessingException heldError = assertInstanceOf(GeminaProcessingException.class, firstError);
                assertEquals(Integer.valueOf(200), heldError.getHttpStatus());
                assertEquals(held, heldError.getResponseBody());
                assertEquals(ACCEPTED_CORRELATION_ID, heldError.getResult().getMeta().getCorrelationId());
            } finally {
                executor.shutdownNow();
            }
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void new_aBodyCutOffMidReadKeepsTheResponseStatusAndHeaders(boolean url) throws Exception {
        // Regression: a body read that failed after the response arrived was
        // raised like a request that got no response, without its status or
        // headers, so a caller couldn't read the 429's Retry-After.
        try (TruncatedReplyServer server = TruncatedReplyServer.start(429, "Retry-After: 30", "{\"detail\":\"slow")) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());
            GeminaDocumentSource source = source(url);

            ApiException error = assertThrows(ApiException.class, () -> client.submitDocument(source, TYPES, null));

            assertEquals(429, error.getCode());
            assertEquals(Collections.singletonList("30"), error.getResponseHeaders().get("retry-after"));
            assertInstanceOf(IOException.class, error.getCause());
        }
    }

    /**
     * Answers one request with a status line and headers, then part of a body
     * whose Content-Length promises 100 bytes more, and closes the
     * connection: the client's body read fails after the response arrived.
     */
    private static final class TruncatedReplyServer implements AutoCloseable {
        private final ServerSocket socket;
        private final Thread thread;
        private volatile IOException failure;

        private TruncatedReplyServer(int status, String header, String partialBody) throws IOException {
            socket = new ServerSocket(0, 1, InetAddress.getLoopbackAddress());
            thread = new Thread(() -> {
                try (Socket connection = socket.accept()) {
                    InputStream in = connection.getInputStream();
                    readRequest(in);
                    byte[] body = partialBody.getBytes(StandardCharsets.UTF_8);
                    OutputStream out = connection.getOutputStream();
                    out.write(("HTTP/1.1 " + status + " Error\r\nContent-Type: application/json\r\n" + header
                            + "\r\nContent-Length: " + (body.length + 100) + "\r\nConnection: close\r\n\r\n")
                            .getBytes(StandardCharsets.US_ASCII));
                    out.write(body);
                    out.flush();
                } catch (IOException e) {
                    failure = e;
                }
            });
            thread.start();
        }

        static TruncatedReplyServer start(int status, String header, String partialBody) throws IOException {
            return new TruncatedReplyServer(status, header, partialBody);
        }

        String url() {
            return "http://127.0.0.1:" + socket.getLocalPort();
        }

        /** Reads the request head and its Content-Length body, so the client finishes sending. */
        private static void readRequest(InputStream in) throws IOException {
            ByteArrayOutputStream head = new ByteArrayOutputStream();
            while (!head.toString("US-ASCII").endsWith("\r\n\r\n")) {
                int next = in.read();
                if (next < 0) {
                    throw new IOException("the request ended inside its headers");
                }
                head.write(next);
            }
            long length = -1;
            for (String line : head.toString("US-ASCII").split("\r\n")) {
                if (line.toLowerCase(java.util.Locale.ROOT).startsWith("content-length:")) {
                    length = Long.parseLong(line.substring("content-length:".length()).trim());
                }
            }
            if (length < 0) {
                throw new IOException("the request has no Content-Length");
            }
            for (long read = 0; read < length; read++) {
                if (in.read() < 0) {
                    throw new IOException("the request body ended early");
                }
            }
        }

        @Override
        public void close() throws Exception {
            socket.close();
            thread.join(10_000);
            if (failure != null) {
                throw failure;
            }
        }
    }

    @FunctionalInterface
    private interface Submission {
        DocumentProcessingResultOutDTO run() throws ApiException;
    }

    /** What {@code submission} threw; fails if it returned. */
    private static Throwable thrownBy(Submission submission) {
        return assertThrows(Throwable.class, submission::run);
    }

    /** A call whose response, once it has arrived, waits for {@code release} before it is handed on. */
    private static final class HeldCall implements Call {
        private final Call delegate;
        private final CountDownLatch arrived;
        private final CountDownLatch release;

        HeldCall(Call delegate, CountDownLatch arrived, CountDownLatch release) {
            this.delegate = delegate;
            this.arrived = arrived;
            this.release = release;
        }

        @Override
        public Response execute() throws IOException {
            Response response = delegate.execute();
            arrived.countDown();
            try {
                if (!release.await(10, TimeUnit.SECONDS)) {
                    throw new IOException("the test never released the held response");
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new IOException(e);
            }
            return response;
        }

        @Override
        public Request request() {
            return delegate.request();
        }

        @Override
        public void enqueue(Callback responseCallback) {
            throw new UnsupportedOperationException("submitDocument executes its call");
        }

        @Override
        public void cancel() {
            delegate.cancel();
        }

        @Override
        public boolean isExecuted() {
            return delegate.isExecuted();
        }

        @Override
        public boolean isCanceled() {
            return delegate.isCanceled();
        }

        @Override
        public Timeout timeout() {
            return delegate.timeout();
        }

        @Override
        public Call clone() {
            return new HeldCall(delegate.clone(), arrived, release);
        }
    }
}
