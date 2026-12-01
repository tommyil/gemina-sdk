package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Collections;
import java.util.List;
import java.util.UUID;
import java.util.stream.Stream;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;

import co.gemina.sdk.generated.ApiException;
import co.gemina.sdk.generated.model.ResponseStatus;
import co.gemina.sdk.generated.model.UploadExtractionTypeEnum;

/**
 * {@link GeminaClient#processDocument}'s submit reads a failed response with
 * {@link GeminaClient#submitDocument}'s classifier (contract §2 rule 1), on
 * the wire; the poll keeps its own mapping.
 */
class GeminaProcessDocumentFailedSubmitTest {

    private static final List<UploadExtractionTypeEnum> TYPES =
            Collections.singletonList(UploadExtractionTypeEnum.INVOICE_HEADERS);
    private static final byte[] PNG_BYTES = {
            (byte) 0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0x00, (byte) 0xff
    };

    @TempDir
    Path tempDir;

    private static String failedEnvelope(String errorCode, String description) {
        return "{\"status\":\"failed\",\"data\":null,\"meta\":null,\"errors\":[{\"error_code\":\""
                + errorCode + "\",\"description\":\"" + description + "\"}]}";
    }

    private GeminaDocumentSource source(boolean url) throws IOException {
        if (url) {
            return GeminaDocumentSource.fromUrl("https://files.example.test/invoice.png");
        }
        File file = tempDir.resolve("invoice.png").toFile();
        Files.write(file.toPath(), PNG_BYTES);
        return GeminaDocumentSource.fromFile(file);
    }

    private static ProcessDocumentOptions noWaiting() {
        return ProcessDocumentOptions.builder().sleeper(millis -> { }).build();
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void new_409WithMetaNullRaisesTheProcessingErrorWithTheResponse(boolean url) throws Exception {
        // Regression: the submit's failed body was read with the result model,
        // which rejects meta: null, so the 409 stayed a plain ApiException.
        String body = failedEnvelope("CONFLICT_ERROR", "extraction types do not match the guide");
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(409, body))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            GeminaProcessingException error = assertThrows(GeminaProcessingException.class,
                    () -> client.processDocument(source(url), TYPES, noWaiting()));

            assertEquals(Integer.valueOf(409), error.getHttpStatus());
            assertEquals(body, error.getResponseBody());
            assertEquals(ResponseStatus.FAILED, error.getResult().getStatus());
            assertNull(error.getResult().getMeta().getCorrelationId());
            assertEquals("CONFLICT_ERROR", error.getResult().getErrors().get(0).get("error_code"));
            ApiException cause = assertInstanceOf(ApiException.class, error.getCause());
            assertEquals(409, cause.getCode());
            assertEquals(body, cause.getResponseBody());
            assertEquals(1, server.requests().size(), "nothing is polled");
        }
    }

    @Test
    void new_401EnvelopeOnTheSubmitRaisesTheProcessingErrorAsSubmitDocumentDoes() throws Exception {
        String body = failedEnvelope("AUTHENTICATION_ERROR", "Invalid API key");
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(401, body))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            GeminaProcessingException error = assertThrows(GeminaProcessingException.class,
                    () -> client.processDocument(source(false), TYPES, noWaiting()));

            assertEquals(Integer.valueOf(401), error.getHttpStatus());
            assertEquals("AUTHENTICATION_ERROR", error.getResult().getErrors().get(0).get("error_code"));
        }
    }

    /** Failed envelopes the result model can't read, sent with a 409. */
    static Stream<Arguments> unreadableEnvelopes() {
        String badData = "{\"status\":\"failed\",\"errors\":[{}],\"meta\":null,\"data\":{\"extractions\":1}}";
        String badServedAt = "{\"status\":\"failed\",\"data\":null,\"meta\":null,"
                + "\"errors\":[{\"error_code\":\"CONFLICT_ERROR\"}],\"servedAt\":\"yesterday\"}";
        return Stream.of(
                Arguments.of(badData, false, false), Arguments.of(badData, true, false),
                Arguments.of(badData, false, true), Arguments.of(badData, true, true),
                Arguments.of(badServedAt, false, false), Arguments.of(badServedAt, true, false),
                Arguments.of(badServedAt, false, true), Arguments.of(badServedAt, true, true));
    }

    @ParameterizedTest
    @MethodSource("unreadableEnvelopes")
    void guard_anEnvelopeTheModelCantReadIsMalformedWithTheResponse(String body, boolean url, boolean wait)
            throws Exception {
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(409, body))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            GeminaException error = assertThrows(GeminaException.class, () -> {
                if (wait) {
                    client.processDocument(source(url), TYPES, noWaiting());
                } else {
                    client.submitDocument(source(url), TYPES);
                }
            });

            assertSame(GeminaException.class, error.getClass());
            assertTrue(error.getMessage().startsWith("Malformed server response:"), error.getMessage());
            assertEquals(Integer.valueOf(409), error.getHttpStatus());
            assertEquals(body, error.getResponseBody());
            assertNotNull(error.getCause());
            assertEquals(1, server.requests().size());
        }
    }

    /** 2xx submit bodies that are not a result: not JSON, or a result the model can't read. */
    static Stream<Arguments> unreadableAcceptedBodies() {
        String html = "<html>gateway</html>";
        String badData = "{\"status\":\"in_process\",\"errors\":[],\"meta\":{\"correlationId\":\""
                + UUID.randomUUID() + "\"},\"data\":{\"extractions\":1}}";
        return Stream.of(Arguments.of(html, false), Arguments.of(html, true),
                Arguments.of(badData, false), Arguments.of(badData, true));
    }

    @ParameterizedTest
    @MethodSource("unreadableAcceptedBodies")
    void new_aSubmitBodyThatIsNotAResultIsMalformedAsSubmitDocumentReadsIt(String body, boolean url)
            throws Exception {
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(202, body))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            GeminaException error = assertThrows(GeminaException.class,
                    () -> client.processDocument(source(url), TYPES, noWaiting()));

            assertSame(GeminaException.class, error.getClass());
            assertTrue(error.getMessage().startsWith("Malformed server response:"), error.getMessage());
            assertEquals(Integer.valueOf(202), error.getHttpStatus());
            assertEquals(body, error.getResponseBody());
            assertEquals(1, server.requests().size(), "nothing is polled");
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void pin_a200FailedBodyWhoseErrorsAreNotObjectsIsMalformed(boolean url) throws Exception {
        String body = "{\"status\":\"failed\",\"data\":null,\"meta\":{},\"errors\":[\"upstream unavailable\"]}";
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(200, body))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            GeminaException error = assertThrows(GeminaException.class,
                    () -> client.processDocument(source(url), TYPES, noWaiting()));

            assertSame(GeminaException.class, error.getClass());
            assertTrue(error.getMessage().startsWith("Malformed server response:"), error.getMessage());
            assertEquals(Integer.valueOf(200), error.getHttpStatus());
            assertEquals(body, error.getResponseBody());
            assertEquals(1, server.requests().size(), "nothing is polled");
        }
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void pin_a200FailedEnvelopeIsTheProcessingErrorWithoutACause(boolean url) throws Exception {
        String body = "{\"status\":\"failed\",\"data\":null,\"meta\":{},"
                + "\"errors\":[{\"error_code\":\"EXTRACTION_FAILED\",\"description\":\"could not read\"}]}";
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(200, body))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            GeminaProcessingException error = assertThrows(GeminaProcessingException.class,
                    () -> client.processDocument(source(url), TYPES, noWaiting()));

            assertEquals(Integer.valueOf(200), error.getHttpStatus());
            assertEquals(body, error.getResponseBody());
            assertNull(error.getCause());
            assertEquals(ResponseStatus.FAILED, error.getResult().getStatus());
            assertEquals("EXTRACTION_FAILED", error.getResult().getErrors().get(0).get("error_code"));
            assertEquals(1, server.requests().size(), "nothing is polled");
        }
    }

    @Test
    void guard_aSubmitBodyThatIsNotTheEnvelopeKeepsTheApiException() throws Exception {
        String body = "{\"detail\":[{\"loc\":[\"body\",\"external_id\"],\"msg\":\"field required\"}]}";
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(422, body))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            ApiException error = assertThrows(ApiException.class,
                    () -> client.processDocument(source(true), TYPES, noWaiting()));

            assertEquals(422, error.getCode());
            assertEquals(body, error.getResponseBody());
        }
    }

    @ParameterizedTest
    @ValueSource(ints = {401, 429})
    void guard_anEnvelopeWithMetaNullWhilePollingStaysATransientFailure(int status) throws Exception {
        UUID correlationId = UUID.randomUUID();
        String pending = "{\"status\":\"pending\",\"data\":null,\"meta\":{\"correlationId\":\"" + correlationId + "\"}}";
        String body = failedEnvelope(status == 401 ? "AUTHENTICATION_ERROR" : "RATE_LIMITED", "try again");
        try (CaptureServer server = CaptureServer.start(request -> "POST".equals(request.method)
                ? new CaptureServer.Response(202, pending)
                : new CaptureServer.Response(status, body))) {
            GeminaClient client = new GeminaClient("test-api-key", server.url());

            ApiException error = assertThrows(ApiException.class,
                    () -> client.processDocument(source(false), TYPES, noWaiting()));

            assertEquals(status, error.getCode());
            assertEquals(body, error.getResponseBody());
            assertEquals(4, server.requests().size(), "one submit, then three polls before giving up");
            assertSame(ApiException.class, error.getClass());
        }
    }
}
