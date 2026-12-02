package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Random;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;

import co.gemina.sdk.generated.ApiException;
import co.gemina.sdk.generated.api.DocumentApi;
import co.gemina.sdk.generated.api.RetrievalApi;
import co.gemina.sdk.generated.model.DocumentProcessingMetaOutDTO;
import co.gemina.sdk.generated.model.DocumentProcessingResultOutDTO;
import co.gemina.sdk.generated.model.QueryMetaDTO;
import co.gemina.sdk.generated.model.QueryMetaDTO.IndexingStateEnum;
import co.gemina.sdk.generated.model.ResponseStatus;
import co.gemina.sdk.generated.model.RetrievalQueryInDTO;
import co.gemina.sdk.generated.model.RetrievalQueryOutDTO;
import co.gemina.sdk.generated.model.UploadExtractionTypeEnum;

/**
 * {@link GeminaClient#waitForProcessingResult} and
 * {@link GeminaClient#waitForIndexingReady}: the processing poll loop's
 * schedule on a saved correlation id, and the same schedule on a retrieval
 * scope's {@code indexingState}. Mocked at the generated-API boundary, no
 * real waiting; one wire test reads the query as sent.
 */
class GeminaWaitsTest {

    private static final String EXTERNAL_ID = "inv-42";
    private static final String END_USER_ID = "end-user-7";

    private GeminaClient client;
    private DocumentApi documentApi;
    private RetrievalApi retrievalApi;
    private MockedPolls results;
    private MockedPolls queries;
    private RecordingSleeper sleeper;

    /** Records requested waits without sleeping. */
    private static final class RecordingSleeper implements Sleeper {
        final List<Long> sleeps = new ArrayList<>();

        @Override
        public void sleep(long millis) {
            sleeps.add(millis);
        }
    }

    /** Random whose nextDouble() is fixed at 0.5 -> jitter factor exactly 1.0. */
    private static final class MidpointRandom extends Random {
        private static final long serialVersionUID = 1L;

        @Override
        public double nextDouble() {
            return 0.5;
        }
    }

    private ProcessDocumentOptions.Builder options() {
        return ProcessDocumentOptions.builder().sleeper(sleeper).random(new MidpointRandom());
    }

    private static DocumentProcessingResultOutDTO result(ResponseStatus status, UUID correlationId) {
        return new DocumentProcessingResultOutDTO()
                .status(status)
                .meta(new DocumentProcessingMetaOutDTO().correlationId(correlationId));
    }

    private static RetrievalQueryOutDTO query(IndexingStateEnum state) {
        return new RetrievalQueryOutDTO().meta(new QueryMetaDTO().mode("structured").count(0).indexingState(state));
    }

    /** Holds a server reply until the test lets it go (at most 5 s). */
    private static void awaitQuietly(CountDownLatch release) {
        try {
            release.await(5, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static ApiException http(int status, String body) {
        return new ApiException("HTTP " + status, status, Collections.<String, List<String>>emptyMap(), body);
    }

    /**
     * Waits 2000 ms, then the rest of a 4.9 s deadline: 2900 ms less the real
     * time the test spent, which counts too.
     */
    private static void assertCutSecondWait(List<Long> sleeps) {
        assertEquals(2, sleeps.size(), sleeps.toString());
        assertEquals(Long.valueOf(2000L), sleeps.get(0));
        assertTrue(sleeps.get(1) > 2_500 && sleeps.get(1) <= 2_900, sleeps.toString());
    }

    @BeforeEach
    void setUp() throws Exception {
        client = new GeminaClient("test-api-key", "http://localhost:1");
        documentApi = mock(DocumentApi.class);
        retrievalApi = mock(RetrievalApi.class);
        client.setDocumentsApi(documentApi);
        client.setRetrievalApi(retrievalApi);
        results = MockedPolls.results(documentApi);
        queries = MockedPolls.queries(retrievalApi);
        sleeper = new RecordingSleeper();
    }

    // -- waitForProcessingResult ------------------------------------------------

    @Test
    void processing_pollsTheSavedIdUntilSuccessWithoutSubmitting() throws Exception {
        UUID correlationId = UUID.randomUUID();
        DocumentProcessingResultOutDTO success = result(ResponseStatus.SUCCESS, correlationId);
        results.whenSent()
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.IN_PROCESS, correlationId)))
                .thenReturn(MockedPolls.ok(success));

        DocumentProcessingResultOutDTO returned = client.waitForProcessingResult(correlationId, options().build());

        assertSame(success, returned);
        verify(documentApi, times(3)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
        verify(documentApi, never()).createWebDocumentProcessingRequestCall(any(), any());
        verify(documentApi, never()).createDocumentProcessingRequestCall(any(), any(), any(), any(), any(), any(),
                any(), any(), any(), any(), any());
        // The first GET comes after the first wait, as in processDocument.
        assertEquals(Arrays.asList(2000L, 3000L, 4500L), sleeper.sleeps);
    }

    @Test
    void processing_failedResultServedAs500RaisesTheProcessingError() throws Exception {
        UUID correlationId = UUID.randomUUID();
        results.whenSent()
                .thenThrow(http(500, "{\"status\":\"failed\",\"data\":null,\"errors\":[{\"error_code\":\"INTERNAL_ERROR\"}],"
                        + "\"meta\":{\"correlationId\":\"" + correlationId + "\"}}"));

        GeminaProcessingException error = assertThrows(GeminaProcessingException.class,
                () -> client.waitForProcessingResult(correlationId, options().build()));

        assertEquals(correlationId, error.getResult().getMeta().getCorrelationId());
        verify(documentApi, times(1)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
    }

    /** The API's answer to a poll for a correlation that is missing or not the caller's (production shape). */
    private static String lookupFailure(UUID correlationId) {
        return "{\"status\":\"failed\",\"meta\":{\"externalId\":null,\"correlationId\":\"" + correlationId
                + "\",\"userId\":null},\"data\":null,\"errors\":[{\"error_code\":\"CORRELATION_NOT_FOUND_ERROR\","
                + "\"description\":\"Unable to locate the requested correlation.\"}],"
                + "\"servedAt\":\"2026-12-02T10:00:00.000000\",\"servedAtTimestamp\":1796205600.0}";
    }

    @Test
    void processing_theLookup404IsTheNativeErrorAtOnce() throws Exception {
        UUID correlationId = UUID.randomUUID();
        ApiException notFound = http(404, lookupFailure(correlationId));
        results.whenSent().thenThrow(notFound);

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.waitForProcessingResult(correlationId, options().build()));

        assertSame(notFound, thrown);
        assertEquals(404, thrown.getCode());
        assertEquals(lookupFailure(correlationId), thrown.getResponseBody());
        verify(documentApi, times(1)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
        assertEquals(Collections.singletonList(2000L), sleeper.sleeps);
    }

    @Test
    void processing_theLookup404OnTheWireEndsProcessDocumentAtOnce() throws Exception {
        UUID correlationId = UUID.randomUUID();
        String pending = "{\"status\":\"pending\",\"data\":null,\"meta\":{\"correlationId\":\"" + correlationId + "\"}}";
        try (CaptureServer server = CaptureServer.start(request -> "POST".equals(request.method)
                ? new CaptureServer.Response(202, pending)
                : new CaptureServer.Response(404, lookupFailure(correlationId)))) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            ApiException thrown = assertThrows(ApiException.class, () -> wired.processDocument(
                    GeminaDocumentSource.fromUrl("https://files.example.test/invoice.png"),
                    Collections.singletonList(UploadExtractionTypeEnum.INVOICE_HEADERS), options().build()));

            assertSame(ApiException.class, thrown.getClass());
            assertEquals(404, thrown.getCode());
            assertEquals(lookupFailure(correlationId), thrown.getResponseBody());
            assertEquals(2, server.requests().size(), "the submit, then one poll");
            assertEquals(Collections.singletonList(2000L), sleeper.sleeps);
        }
    }

    @Test
    void processing_aLookup404PastTheDeadlineIsStillTheNativeError() throws Exception {
        UUID correlationId = UUID.randomUUID();
        ApiException notFound = http(404, lookupFailure(correlationId));
        // A 2.1 s deadline: wait 2000 ms, then the poll answers 200 ms later, past it.
        results.whenSent().thenAnswer(invocation -> {
            Thread.sleep(200);
            throw notFound;
        });

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.waitForProcessingResult(correlationId, options().timeoutSeconds(2.1).build()));

        assertSame(notFound, thrown);
    }

    @Test
    void processing_a404WithoutTheLookupErrorIsATransientFailure() throws Exception {
        UUID correlationId = UUID.randomUUID();
        ApiException third = http(404, "{\"detail\":\"Not Found\"}");
        results.whenSent()
                .thenThrow(http(404, "{\"detail\":\"Not Found\"}"))
                .thenThrow(http(404, "{\"detail\":\"Not Found\"}"))
                .thenThrow(third);

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.waitForProcessingResult(correlationId, options().build()));

        assertSame(third, thrown);
        verify(documentApi, times(3)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
    }

    @Test
    void processing_aFailedResultServedAs404IsStillTheProcessingError() throws Exception {
        UUID correlationId = UUID.randomUUID();
        results.whenSent()
                .thenThrow(http(404, "{\"status\":\"failed\",\"data\":null,\"errors\":[{\"error_code\":\"FILE_NOT_FOUND\"}],"
                        + "\"meta\":{\"correlationId\":\"" + correlationId + "\"}}"));

        GeminaProcessingException error = assertThrows(GeminaProcessingException.class,
                () -> client.waitForProcessingResult(correlationId, options().build()));

        assertEquals(correlationId, error.getResult().getMeta().getCorrelationId());
        verify(documentApi, times(1)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
    }

    /**
     * The API's answer to a poll whose API key is revoked or unknown (production
     * shape): the failed envelope, its {@code meta} an object of nulls.
     */
    private static final String REVOKED_KEY_403 = "{\"servedAt\":\"2026-12-02T10:00:00.000000\","
            + "\"servedAtTimestamp\":1796205600.0,\"createdAt\":null,\"createdAtTimestamp\":null,"
            + "\"status\":\"failed\",\"meta\":{\"externalId\":null,\"correlationId\":null,\"userId\":null},"
            + "\"data\":null,\"errors\":[{\"error_code\":\"ACCESS_DENIED_ERROR\",\"description\":\"Access Denied: "
            + "API Key has been revoked or expired. Create a key at https://console.gemina.co/api-keys\"}]}";

    /** The same answer when the caller's IP is not in the API key's allowlist. */
    private static final String IP_NOT_ALLOWED_403 = "{\"servedAt\":\"2026-12-02T10:00:00.000000\","
            + "\"servedAtTimestamp\":1796205600.0,\"createdAt\":null,\"createdAtTimestamp\":null,"
            + "\"status\":\"failed\",\"meta\":{\"externalId\":null,\"correlationId\":null,\"userId\":null},"
            + "\"data\":null,\"errors\":[{\"error_code\":\"IP_NOT_ALLOWED\",\"description\":\"IP Not Allowed: "
            + "Access Denied: source IP not in this API key's IP allowlist. Add the IP to the allowlist or "
            + "disable it. Manage keys at https://console.gemina.co/api-keys\"}]}";

    @ParameterizedTest
    @ValueSource(strings = {REVOKED_KEY_403, IP_NOT_ALLOWED_403})
    void processing_aRejectedKey403IsTheNativeErrorAtOnce(String body) throws Exception {
        UUID correlationId = UUID.randomUUID();
        ApiException rejected = http(403, body);
        results.whenSent().thenThrow(rejected);

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.waitForProcessingResult(correlationId, options().build()));

        assertSame(rejected, thrown);
        assertEquals(403, thrown.getCode());
        assertEquals(body, thrown.getResponseBody());
        verify(documentApi, times(1)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
        assertEquals(Collections.singletonList(2000L), sleeper.sleeps);
    }

    @Test
    void processing_aRevokedKey403OnTheWireEndsProcessDocumentAtOnce() throws Exception {
        UUID correlationId = UUID.randomUUID();
        String pending = "{\"status\":\"pending\",\"data\":null,\"meta\":{\"correlationId\":\"" + correlationId + "\"}}";
        try (CaptureServer server = CaptureServer.start(request -> "POST".equals(request.method)
                ? new CaptureServer.Response(202, pending)
                : new CaptureServer.Response(403, REVOKED_KEY_403))) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            ApiException thrown = assertThrows(ApiException.class, () -> wired.processDocument(
                    GeminaDocumentSource.fromUrl("https://files.example.test/invoice.png"),
                    Collections.singletonList(UploadExtractionTypeEnum.INVOICE_HEADERS), options().build()));

            assertSame(ApiException.class, thrown.getClass());
            assertEquals(403, thrown.getCode());
            assertEquals(REVOKED_KEY_403, thrown.getResponseBody());
            assertEquals(2, server.requests().size(), "the submit, then one poll");
            assertEquals(Collections.singletonList(2000L), sleeper.sleeps);
        }
    }

    @Test
    void processing_aFailedResultServedAs403UnderAnotherCodeIsStillTheProcessingError() throws Exception {
        UUID correlationId = UUID.randomUUID();
        results.whenSent()
                .thenThrow(http(403, "{\"status\":\"failed\",\"data\":null,\"errors\":[{\"error_code\":\"FORBIDDEN_DOCUMENT\"}],"
                        + "\"meta\":{\"correlationId\":\"" + correlationId + "\"}}"));

        GeminaProcessingException error = assertThrows(GeminaProcessingException.class,
                () -> client.waitForProcessingResult(correlationId, options().build()));

        assertEquals(correlationId, error.getResult().getMeta().getCorrelationId());
        verify(documentApi, times(1)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
    }

    @Test
    void processing_a403WithoutTheEnvelopeIsATransientFailure() throws Exception {
        UUID correlationId = UUID.randomUUID();
        ApiException third = http(403, "<html><body>403 Forbidden</body></html>");
        results.whenSent()
                .thenThrow(http(403, "<html><body>403 Forbidden</body></html>"))
                .thenThrow(http(403, "<html><body>403 Forbidden</body></html>"))
                .thenThrow(third);

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.waitForProcessingResult(correlationId, options().build()));

        assertSame(third, thrown);
        verify(documentApi, times(3)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
    }

    @Test
    void processing_timeoutCarriesTheIdAndTheLastPolledResult() throws Exception {
        UUID correlationId = UUID.randomUUID();
        DocumentProcessingResultOutDTO first = result(ResponseStatus.PENDING, correlationId);
        results.whenSent()
                .thenReturn(MockedPolls.ok(first))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.IN_PROCESS, correlationId)));

        // A 4.9 s deadline: wait 2000, poll, then the second wait is cut to the
        // 2900 ms left, and nothing is polled after the deadline.
        GeminaTimeoutException timeout = assertThrows(GeminaTimeoutException.class,
                () -> client.waitForProcessingResult(correlationId, options().timeoutSeconds(4.9).build()));

        assertEquals(correlationId, timeout.getCorrelationId());
        assertSame(first, timeout.getLastResult());
        assertCutSecondWait(sleeper.sleeps);
        verify(documentApi, times(1)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
        assertTrue(timeout.getMessage().contains("waitForProcessingResult"), timeout.getMessage());
    }

    @Test
    void processing_aFirstWaitLongerThanTheDeadlineIsCutAndNothingIsPolled() throws Exception {
        UUID correlationId = UUID.randomUUID();

        GeminaTimeoutException timeout = assertThrows(GeminaTimeoutException.class,
                () -> client.waitForProcessingResult(correlationId,
                        options().timeoutSeconds(1.0).initialIntervalSeconds(2.0).build()));

        assertNull(timeout.getLastResult());
        // One wait, cut from 2000 ms to the time left of the 1 s deadline.
        assertEquals(1, sleeper.sleeps.size(), sleeper.sleeps.toString());
        assertTrue(sleeper.sleeps.get(0) > 900 && sleeper.sleeps.get(0) <= 1000, sleeper.sleeps.toString());
        verify(documentApi, never()).getDocumentProcessingResultByCorrelationIdCall(any(), any());
    }

    @Test
    void processing_aPollSlowerThanTheDeadlineIsCutAtTheDeadline() throws Exception {
        UUID correlationId = UUID.randomUUID();
        String success = "{\"status\":\"success\",\"data\":null,\"meta\":{\"correlationId\":\"" + correlationId + "\"}}";
        CountDownLatch release = new CountDownLatch(1);
        try (CaptureServer server = CaptureServer.start(request -> {
            awaitQuietly(release);
            return new CaptureServer.Response(200, success);
        })) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());
            long started = System.nanoTime();

            // Real waits: 100 ms, then a poll the server holds; the poll is
            // bounded by the ~900 ms left, so the deadline ends the wait.
            GeminaTimeoutException timeout = assertThrows(GeminaTimeoutException.class,
                    () -> wired.waitForProcessingResult(correlationId,
                            ProcessDocumentOptions.builder().random(new MidpointRandom())
                                    .timeoutSeconds(1.0).initialIntervalSeconds(0.1).build()));

            long tookMillis = (System.nanoTime() - started) / 1_000_000L;
            release.countDown();
            // The cut-off poll is the cause: OkHttp's call timeout, as the generated client raises it.
            ApiException cutOff = assertInstanceOf(ApiException.class, timeout.getCause());
            assertInstanceOf(java.io.InterruptedIOException.class, cutOff.getCause());
            assertEquals(1, server.requests().size());
            assertTrue(tookMillis >= 1000 && tookMillis < 4000, "took " + tookMillis + " ms");
        }
    }

    @Test
    void schedule_aFirstIntervalAboveTheCapIsRejected() {
        // The first wait can't exceed maxIntervalSeconds: the options refuse an
        // initial interval above the cap before any wait starts.
        assertThrows(IllegalArgumentException.class,
                () -> options().initialIntervalSeconds(60).maxIntervalSeconds(5).build());
    }

    @Test
    void processing_timeoutBeforeAnyPollCarriesNoResult() throws Exception {
        UUID correlationId = UUID.randomUUID();

        GeminaTimeoutException timeout = assertThrows(GeminaTimeoutException.class,
                () -> client.waitForProcessingResult(correlationId, options().timeoutSeconds(0.0001).build()));

        assertEquals(correlationId, timeout.getCorrelationId());
        assertNull(timeout.getLastResult());
        // At most one wait, cut to the 0.1 ms left (rounded up to 1 ms).
        assertTrue(sleeper.sleeps.isEmpty() || sleeper.sleeps.equals(Collections.singletonList(1L)),
                sleeper.sleeps.toString());
        verify(documentApi, never()).getDocumentProcessingResultByCorrelationIdCall(any(), any());
    }

    @Test
    void processing_threeConsecutiveBlipsRethrowTheLastUnchanged() throws Exception {
        UUID correlationId = UUID.randomUUID();
        ApiException third = http(502, "lb blip 3");
        results.whenSent()
                .thenThrow(http(502, "lb blip 1"))
                .thenThrow(http(502, "lb blip 2"))
                .thenThrow(third);

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.waitForProcessingResult(correlationId, options().build()));

        assertSame(third, thrown);
        verify(documentApi, times(3)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
    }

    @Test
    void processing_eachPollIsBoundedByTheTimeLeft() throws Exception {
        UUID correlationId = UUID.randomUUID();
        results.whenSent().thenReturn(MockedPolls.ok(result(ResponseStatus.SUCCESS, correlationId)));

        client.waitForProcessingResult(correlationId, options().timeoutSeconds(10).build());

        // 10 s less the 2 s first wait and the little real time spent.
        long boundMillis = TimeUnit.NANOSECONDS.toMillis(results.timeout.timeoutNanos());
        assertTrue(boundMillis > 7_500 && boundMillis <= 8_000, "bound " + boundMillis + " ms");
    }

    @Test
    void processing_aShorterCallTimeoutTheClientSetIsKept() throws Exception {
        UUID correlationId = UUID.randomUUID();
        results.timeout.timeout(1, TimeUnit.SECONDS); // the OkHttp client's callTimeout
        results.whenSent().thenReturn(MockedPolls.ok(result(ResponseStatus.SUCCESS, correlationId)));

        client.waitForProcessingResult(correlationId, options().timeoutSeconds(300).build());

        assertEquals(TimeUnit.SECONDS.toNanos(1), results.timeout.timeoutNanos());
    }

    @Test
    void processing_aLongerCallTimeoutTheClientSetIsCutToTheTimeLeft() throws Exception {
        UUID correlationId = UUID.randomUUID();
        results.timeout.timeout(600, TimeUnit.SECONDS); // the OkHttp client's callTimeout
        results.whenSent().thenReturn(MockedPolls.ok(result(ResponseStatus.SUCCESS, correlationId)));

        client.waitForProcessingResult(correlationId, options().timeoutSeconds(10).build());

        long boundMillis = TimeUnit.NANOSECONDS.toMillis(results.timeout.timeoutNanos());
        assertTrue(boundMillis > 7_500 && boundMillis <= 8_000, "bound " + boundMillis + " ms");
    }

    @Test
    void processing_theClientsCallTimeoutStillCutsAPollOnTheWire() throws Exception {
        UUID correlationId = UUID.randomUUID();
        String success = "{\"status\":\"success\",\"data\":null,\"meta\":{\"correlationId\":\"" + correlationId + "\"}}";
        CountDownLatch release = new CountDownLatch(1);
        try (CaptureServer server = CaptureServer.start(request -> {
            awaitQuietly(release);
            return new CaptureServer.Response(200, success);
        })) {
            GeminaApiClient apiClient = new GeminaApiClient();
            apiClient.setBasePath(server.url());
            apiClient.setApiKey("test-api-key");
            apiClient.setHttpClient(apiClient.getHttpClient().newBuilder()
                    .callTimeout(200, TimeUnit.MILLISECONDS).build());
            GeminaClient wired = new GeminaClient(apiClient);
            long started = System.nanoTime();

            // A 300 s budget, but each poll is cut by the client's 200 ms call
            // timeout: three cut-off polls in a row rethrow the last.
            ApiException thrown = assertThrows(ApiException.class,
                    () -> wired.waitForProcessingResult(correlationId, options().timeoutSeconds(300).build()));

            long tookMillis = (System.nanoTime() - started) / 1_000_000L;
            release.countDown();
            assertInstanceOf(java.io.InterruptedIOException.class, thrown.getCause());
            assertTrue(tookMillis < 4_000, "took " + tookMillis + " ms");
        }
    }

    @Test
    void processing_aFailureThatEndsAfterTheDeadlineIsTheTimeoutNotTheApiException() throws Exception {
        UUID correlationId = UUID.randomUUID();
        ApiException late = http(504, "gateway timeout");
        // Waits 2000 + 3000 + 4500 of a 9.6 s deadline leave ~100 ms; the third
        // poll fails 200 ms later, past the deadline.
        results.whenSent()
                .thenThrow(http(502, "blip 1"))
                .thenThrow(http(502, "blip 2"))
                .thenAnswer(invocation -> {
                    Thread.sleep(200);
                    throw late;
                });

        GeminaTimeoutException timeout = assertThrows(GeminaTimeoutException.class,
                () -> client.waitForProcessingResult(correlationId, options().timeoutSeconds(9.6).build()));

        assertSame(late, timeout.getCause());
        assertEquals(Arrays.asList(2000L, 3000L, 4500L), sleeper.sleeps);
        verify(documentApi, times(3)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
    }

    @Test
    void processing_aStatusThisSdkDoesntKnowKeepsThePollGoing() throws Exception {
        UUID correlationId = UUID.randomUUID();
        String reviewing = "{\"status\":\"reviewing\",\"data\":null,\"meta\":{\"correlationId\":\"" + correlationId + "\"}}";
        String success = "{\"status\":\"success\",\"data\":null,\"meta\":{\"correlationId\":\"" + correlationId + "\"}}";
        AtomicInteger polls = new AtomicInteger();
        try (CaptureServer server = CaptureServer.start(request -> "POST".equals(request.method)
                ? new CaptureServer.Response(202, reviewing)
                : new CaptureServer.Response(200, polls.incrementAndGet() < 2 ? reviewing : success))) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            DocumentProcessingResultOutDTO returned = wired.processDocument(
                    GeminaDocumentSource.fromUrl("https://files.example.test/invoice.png"),
                    Collections.singletonList(UploadExtractionTypeEnum.INVOICE_HEADERS), options().build());

            assertEquals(ResponseStatus.SUCCESS, returned.getStatus());
            assertEquals(3, server.requests().size(), "the submit, then two polls");
        }
    }

    /**
     * Pins a known cross-SDK difference (contract §2 "One wait schedule"): a
     * poll failure is each SDK's own, in Java the generated ApiException. A 200
     * the result model can't read raises the decoder's error, which is not one,
     * so it ends the wait after one poll. For this body that is Gson's
     * ClassCastException from the generated model's validation, unwrapped. C#
     * retries the same body as a transient failure.
     */
    @Test
    void processing_knownDifference_anUnreadable200PollBodyEndsTheWaitAtOnce() throws Exception {
        UUID correlationId = UUID.randomUUID();
        String unreadable = "{\"status\":\"success\",\"errors\":[],\"meta\":{\"correlationId\":\"" + correlationId
                + "\"},\"data\":{\"extractions\":1}}";
        String success = "{\"status\":\"success\",\"data\":null,\"meta\":{\"correlationId\":\"" + correlationId + "\"}}";
        AtomicInteger polls = new AtomicInteger();
        try (CaptureServer server = CaptureServer.start(request ->
                new CaptureServer.Response(200, polls.incrementAndGet() == 1 ? unreadable : success))) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            ClassCastException error = assertThrows(ClassCastException.class,
                    () -> wired.waitForProcessingResult(correlationId, options().build()));

            assertNull(error.getCause());
            assertEquals(1, server.requests().size(), "one poll; the queued success is never fetched");
            assertEquals(Collections.singletonList(2000L), sleeper.sleeps);
        }
    }

    @Test
    void processing_nullIdIsRejectedBeforeAnyRequest() {
        assertThrows(IllegalArgumentException.class, () -> client.waitForProcessingResult(null));
        verifyNoInteractions(documentApi);
    }

    // -- addExtractionsAndWait ---------------------------------------------------

    /** The add-on POST's 202 for {@code documentId}, with {@code pollCorrelationId} or without it. */
    private static String addOnAccepted(UUID documentId, UUID pollCorrelationId) {
        return "{\"status\":\"in_process\",\"data\":{\"extractions\":[]},"
                + "\"meta\":{\"documentId\":\"" + documentId + "\",\"createdAt\":\"2026-12-02T10:00:00Z\","
                + "\"contentPurgedAt\":null}"
                + (pollCorrelationId != null ? ",\"pollCorrelationId\":\"" + pollCorrelationId + "\"" : "") + "}";
    }

    @Test
    void addOn_pollsThePollCorrelationIdUntilTerminal() throws Exception {
        UUID documentId = UUID.randomUUID();
        UUID correlationId = UUID.randomUUID();
        try (CaptureServer server = CaptureServer.start(request -> "POST".equals(request.method)
                ? new CaptureServer.Response(202, addOnAccepted(documentId, correlationId))
                : new CaptureServer.Response(200, CaptureServer.successResult(correlationId)))) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            DocumentProcessingResultOutDTO returned = wired.addExtractionsAndWait(documentId,
                    Collections.singletonList(UploadExtractionTypeEnum.INVOICE_LINE_ITEMS), options().build());

            assertEquals(ResponseStatus.SUCCESS, returned.getStatus());
            assertEquals(2, server.requests().size(), "the add-on POST, then one poll");
            assertEquals("/api/v1/documents/" + documentId + "/extractions", server.requests().get(0).path);
            assertEquals("/api/v1/documents/results/" + correlationId, server.requests().get(1).path);
        }
    }

    @Test
    void addOn_aResponseWithoutPollCorrelationIdIsMalformed() throws Exception {
        UUID documentId = UUID.randomUUID();
        String accepted = addOnAccepted(documentId, null);
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(202, accepted))) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            GeminaException error = assertThrows(GeminaException.class, () -> wired.addExtractionsAndWait(documentId,
                    Collections.singletonList(UploadExtractionTypeEnum.INVOICE_LINE_ITEMS), options().build()));

            assertSame(GeminaException.class, error.getClass());
            assertTrue(error.getMessage().startsWith("Malformed server response:"), error.getMessage());
            assertEquals(Integer.valueOf(202), error.getHttpStatus());
            assertEquals(accepted, error.getResponseBody());
            assertTrue(error.getCause() != null, "the model's rejection is the cause");
            assertEquals(1, server.requests().size(), "nothing is polled");
        }
    }

    @Test
    void addOn_aRejectedRequestIsTheApiExceptionUnchanged() throws Exception {
        UUID documentId = UUID.randomUUID();
        String conflict = "{\"status\":\"failed\",\"data\":null,\"meta\":null,"
                + "\"errors\":[{\"error_code\":\"EXTRACTION_TYPE_ALREADY_PRESENT\"}]}";
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(409, conflict))) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            ApiException error = assertThrows(ApiException.class, () -> wired.addExtractionsAndWait(documentId,
                    Collections.singletonList(UploadExtractionTypeEnum.INVOICE_LINE_ITEMS), options().build()));

            assertSame(ApiException.class, error.getClass());
            assertEquals(409, error.getCode());
            assertEquals(conflict, error.getResponseBody());
            assertEquals(Collections.singletonList("application/json"), error.getResponseHeaders().get("content-type"));
            assertEquals(1, server.requests().size());
        }
    }

    // -- waitForIndexingReady ---------------------------------------------------

    @Test
    void indexing_sendsAStructuredQueryForTheExactScope() throws Exception {
        queries.whenSent().thenReturn(MockedPolls.ok(query(IndexingStateEnum.READY)));

        client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build());

        ArgumentCaptor<RetrievalQueryInDTO> captor = ArgumentCaptor.forClass(RetrievalQueryInDTO.class);
        verify(retrievalApi).retrievalQueryCall(captor.capture(), isNull());
        RetrievalQueryInDTO body = captor.getValue();
        assertEquals(RetrievalQueryInDTO.ModeEnum.STRUCTURED, body.getMode());
        assertEquals(Integer.valueOf(1), body.getLimit());
        assertEquals(EXTERNAL_ID, body.getFilters().getExternalId());
        assertEquals(END_USER_ID, body.getFilters().getEndUserId());
    }

    @Test
    void indexing_theQueryOnTheWireCarriesOnlyTheScope() throws Exception {
        String ready = "{\"items\":[],\"meta\":{\"mode\":\"structured\",\"count\":1,"
                + "\"indexingReady\":true,\"indexingState\":\"ready\"}}";
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(200, ready))) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            QueryMetaDTO meta = wired.waitForIndexingReady(EXTERNAL_ID, null, options().build());

            assertEquals(IndexingStateEnum.READY, meta.getIndexingState());
            assertEquals(1, server.requests().size());
            CaptureServer.Request sent = server.requests().get(0);
            assertEquals("POST", sent.method);
            assertEquals("/api/v1/retrieval/query", sent.path);
            JsonObject body = JsonParser.parseString(sent.bodyText()).getAsJsonObject();
            assertEquals("structured", body.get("mode").getAsString());
            assertEquals(1, body.get("limit").getAsInt());
            JsonObject filters = body.getAsJsonObject("filters");
            assertEquals(EXTERNAL_ID, filters.get("externalId").getAsString());
            // No endUserId given: none is sent, so a pinned session token supplies it.
            assertFalse(filters.has("endUserId"), filters.toString());
        }
    }

    @Test
    void indexing_theExternalIdOnlyOverloadSendsNoEndUserForAPinnedToken() throws Exception {
        queries.whenSent().thenReturn(MockedPolls.ok(query(IndexingStateEnum.READY)));

        QueryMetaDTO meta = client.waitForIndexingReady(EXTERNAL_ID);

        assertEquals(IndexingStateEnum.READY, meta.getIndexingState());
        ArgumentCaptor<RetrievalQueryInDTO> captor = ArgumentCaptor.forClass(RetrievalQueryInDTO.class);
        verify(retrievalApi).retrievalQueryCall(captor.capture(), isNull());
        assertEquals(EXTERNAL_ID, captor.getValue().getFilters().getExternalId());
        assertNull(captor.getValue().getFilters().getEndUserId());
    }

    @Test
    void indexing_preparingIsWaitedOutUntilReady() throws Exception {
        RetrievalQueryOutDTO ready = query(IndexingStateEnum.READY);
        queries.whenSent()
                .thenReturn(MockedPolls.ok(query(IndexingStateEnum.PREPARING)))
                .thenReturn(MockedPolls.ok(query(IndexingStateEnum.PREPARING)))
                .thenReturn(MockedPolls.ok(ready));

        QueryMetaDTO meta = client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build());

        assertSame(ready.getMeta(), meta);
        verify(retrievalApi, times(3)).retrievalQueryCall(any(), any());
        assertEquals(Arrays.asList(2000L, 3000L, 4500L), sleeper.sleeps);
    }

    @Test
    void indexing_unavailableRaisesAtOnce() throws Exception {
        RetrievalQueryOutDTO unavailable = query(IndexingStateEnum.UNAVAILABLE);
        queries.whenSent().thenReturn(MockedPolls.ok(unavailable));

        GeminaIndexingException error = assertThrows(GeminaIndexingException.class,
                () -> client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build()));

        assertEquals(GeminaIndexingReason.UNAVAILABLE, error.getReason());
        assertEquals(EXTERNAL_ID, error.getExternalId());
        assertEquals(END_USER_ID, error.getEndUserId());
        assertSame(unavailable.getMeta(), error.getLastMeta());
        assertTrue(error.getMessage().contains(EXTERNAL_ID), error.getMessage());
        verify(retrievalApi, times(1)).retrievalQueryCall(any(), any());
    }

    @Test
    void indexing_noStateRaisesAtOnceAndSaysWhy() throws Exception {
        RetrievalQueryOutDTO noState = query(null);
        queries.whenSent().thenReturn(MockedPolls.ok(noState));

        GeminaIndexingException error = assertThrows(GeminaIndexingException.class,
                () -> client.waitForIndexingReady(EXTERNAL_ID, null, options().build()));

        assertEquals(GeminaIndexingReason.NO_STATE, error.getReason());
        assertNull(error.getEndUserId());
        assertSame(noState.getMeta(), error.getLastMeta());
        assertTrue(error.getMessage().contains("endUserId"), error.getMessage());
        verify(retrievalApi, times(1)).retrievalQueryCall(any(), any());
    }

    @Test
    void indexing_unknownStateRaisesAtOnce() throws Exception {
        String archived = "{\"items\":[],\"meta\":{\"mode\":\"structured\",\"count\":0,\"indexingState\":\"archived\"}}";
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(200, archived))) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            GeminaIndexingException error = assertThrows(GeminaIndexingException.class,
                    () -> wired.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build()));

            assertEquals(GeminaIndexingReason.UNKNOWN_STATE, error.getReason());
            assertEquals(IndexingStateEnum.UNKNOWN_DEFAULT_OPEN_API, error.getLastMeta().getIndexingState());
            assertEquals(1, server.requests().size());
        }
    }

    @Test
    void indexing_timeoutNamesTheScopeAndCarriesTheLastMeta() throws Exception {
        RetrievalQueryOutDTO first = query(IndexingStateEnum.PREPARING);
        queries.whenSent()
                .thenReturn(MockedPolls.ok(first))
                .thenReturn(MockedPolls.ok(query(IndexingStateEnum.PREPARING)));

        GeminaIndexingException error = assertThrows(GeminaIndexingException.class,
                () -> client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().timeoutSeconds(4.9).build()));

        assertEquals(GeminaIndexingReason.TIMEOUT, error.getReason());
        assertEquals(EXTERNAL_ID, error.getExternalId());
        assertEquals(END_USER_ID, error.getEndUserId());
        assertSame(first.getMeta(), error.getLastMeta());
        assertTrue(error.getMessage().contains(EXTERNAL_ID) && error.getMessage().contains(END_USER_ID),
                error.getMessage());
        // The second wait is cut to the time left; no query after the deadline.
        assertCutSecondWait(sleeper.sleeps);
        verify(retrievalApi, times(1)).retrievalQueryCall(any(), any());
    }

    @Test
    void indexing_aQuerySlowerThanTheDeadlineIsCutAtTheDeadline() throws Exception {
        String ready = "{\"items\":[],\"meta\":{\"mode\":\"structured\",\"count\":1,\"indexingState\":\"ready\"}}";
        CountDownLatch release = new CountDownLatch(1);
        try (CaptureServer server = CaptureServer.start(request -> {
            awaitQuietly(release);
            return new CaptureServer.Response(200, ready);
        })) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            GeminaIndexingException error = assertThrows(GeminaIndexingException.class,
                    () -> wired.waitForIndexingReady(EXTERNAL_ID, END_USER_ID,
                            ProcessDocumentOptions.builder().random(new MidpointRandom())
                                    .timeoutSeconds(1.0).initialIntervalSeconds(0.1).build()));

            release.countDown();
            assertEquals(GeminaIndexingReason.TIMEOUT, error.getReason());
            assertInstanceOf(ApiException.class, error.getCause());
            assertEquals(1, server.requests().size());
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"{\"items\":[]}", "{\"items\":[],\"meta\":null}"})
    void indexing_aResponseWithoutMetaIsMalformedAtOnce(String body) throws Exception {
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(200, body))) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            GeminaException error = assertThrows(GeminaException.class,
                    () -> wired.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build()));

            assertSame(GeminaException.class, error.getClass());
            assertTrue(error.getMessage().startsWith("Malformed server response:"), error.getMessage());
            assertEquals(1, server.requests().size());
        }
    }

    @Test
    void indexing_aJsonNullResponseIsMalformedAtOnceLikeOneWithoutMeta() throws Exception {
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(200, "null"))) {
            GeminaClient wired = new GeminaClient("test-api-key", server.url());

            GeminaException error = assertThrows(GeminaException.class,
                    () -> wired.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build()));

            assertSame(GeminaException.class, error.getClass());
            assertEquals("Malformed server response: the retrieval query response has no meta", error.getMessage());
            assertEquals(1, server.requests().size());
        }
    }

    @Test
    void indexing_aDecodedQueryWithoutMetaIsMalformed() throws Exception {
        queries.whenSent().thenReturn(MockedPolls.ok(new RetrievalQueryOutDTO()));

        GeminaException error = assertThrows(GeminaException.class,
                () -> client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build()));

        assertSame(GeminaException.class, error.getClass());
        assertEquals("Malformed server response: the retrieval query response has no meta", error.getMessage());
    }

    @Test
    void indexing_aBlipIsRetriedOnTheSameSchedule() throws Exception {
        RetrievalQueryOutDTO ready = query(IndexingStateEnum.READY);
        queries.whenSent()
                .thenThrow(http(503, "upstream connect error"))
                .thenReturn(MockedPolls.ok(ready));

        QueryMetaDTO meta = client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build());

        assertSame(ready.getMeta(), meta);
        assertEquals(Arrays.asList(2000L, 3000L), sleeper.sleeps);
    }

    @Test
    void indexing_threeConsecutiveFailuresRethrowTheLastUnchanged() throws Exception {
        ApiException third = http(429, "{\"status\":\"failed\",\"errors\":[{\"error_code\":\"RATE_LIMITED\"}]}");
        queries.whenSent()
                .thenThrow(http(429, "first"))
                .thenThrow(http(429, "second"))
                .thenThrow(third);

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build()));

        assertSame(third, thrown);
        verify(retrievalApi, times(3)).retrievalQueryCall(any(), any());
    }

    @Test
    void indexing_emptyExternalIdIsRejectedBeforeAnyRequest() {
        assertThrows(IllegalArgumentException.class, () -> client.waitForIndexingReady("", END_USER_ID));
        assertThrows(IllegalArgumentException.class, () -> client.waitForIndexingReady(null, END_USER_ID));
        verifyNoInteractions(retrievalApi);
    }
}
