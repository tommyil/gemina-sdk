package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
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

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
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

    private static ApiException http(int status, String body) {
        return new ApiException("HTTP " + status, status, Collections.<String, List<String>>emptyMap(), body);
    }

    @BeforeEach
    void setUp() {
        client = new GeminaClient("test-api-key", "http://localhost:1");
        documentApi = mock(DocumentApi.class);
        retrievalApi = mock(RetrievalApi.class);
        client.setDocumentsApi(documentApi);
        client.setRetrievalApi(retrievalApi);
        sleeper = new RecordingSleeper();
    }

    // -- waitForProcessingResult ------------------------------------------------

    @Test
    void processing_pollsTheSavedIdUntilSuccessWithoutSubmitting() throws Exception {
        UUID correlationId = UUID.randomUUID();
        DocumentProcessingResultOutDTO success = result(ResponseStatus.SUCCESS, correlationId);
        when(documentApi.getDocumentProcessingResultByCorrelationId(correlationId))
                .thenReturn(result(ResponseStatus.PENDING, correlationId))
                .thenReturn(result(ResponseStatus.IN_PROCESS, correlationId))
                .thenReturn(success);

        DocumentProcessingResultOutDTO returned = client.waitForProcessingResult(correlationId, options().build());

        assertSame(success, returned);
        verify(documentApi, times(3)).getDocumentProcessingResultByCorrelationId(correlationId);
        verify(documentApi, never()).createWebDocumentProcessingRequest(any());
        // The first GET comes after the first wait, as in processDocument.
        assertEquals(Arrays.asList(2000L, 3000L, 4500L), sleeper.sleeps);
    }

    @Test
    void processing_failedResultServedAs500RaisesTheProcessingError() throws Exception {
        UUID correlationId = UUID.randomUUID();
        when(documentApi.getDocumentProcessingResultByCorrelationId(correlationId))
                .thenThrow(http(500, "{\"status\":\"failed\",\"data\":null,\"errors\":[{\"error_code\":\"INTERNAL_ERROR\"}],"
                        + "\"meta\":{\"correlationId\":\"" + correlationId + "\"}}"));

        GeminaProcessingException error = assertThrows(GeminaProcessingException.class,
                () -> client.waitForProcessingResult(correlationId, options().build()));

        assertEquals(correlationId, error.getResult().getMeta().getCorrelationId());
        verify(documentApi, times(1)).getDocumentProcessingResultByCorrelationId(correlationId);
    }

    @Test
    void processing_timeoutCarriesTheIdAndTheLastPolledResult() throws Exception {
        UUID correlationId = UUID.randomUUID();
        DocumentProcessingResultOutDTO first = result(ResponseStatus.PENDING, correlationId);
        DocumentProcessingResultOutDTO second = result(ResponseStatus.IN_PROCESS, correlationId);
        when(documentApi.getDocumentProcessingResultByCorrelationId(correlationId))
                .thenReturn(first)
                .thenReturn(second);

        // Waits 2000 + 3000 = 5000 ms of a 4.9 s deadline: two polls, then the timeout.
        GeminaTimeoutException timeout = assertThrows(GeminaTimeoutException.class,
                () -> client.waitForProcessingResult(correlationId, options().timeoutSeconds(4.9).build()));

        assertEquals(correlationId, timeout.getCorrelationId());
        assertSame(second, timeout.getLastResult());
        assertEquals(Arrays.asList(2000L, 3000L), sleeper.sleeps);
    }

    @Test
    void processing_timeoutBeforeAnyPollCarriesNoResult() throws Exception {
        UUID correlationId = UUID.randomUUID();

        GeminaTimeoutException timeout = assertThrows(GeminaTimeoutException.class,
                () -> client.waitForProcessingResult(correlationId, options().timeoutSeconds(0.0001).build()));

        assertEquals(correlationId, timeout.getCorrelationId());
        assertNull(timeout.getLastResult());
        assertTrue(sleeper.sleeps.isEmpty());
        verify(documentApi, never()).getDocumentProcessingResultByCorrelationId(any());
    }

    @Test
    void processing_threeConsecutiveBlipsRethrowTheLastUnchanged() throws Exception {
        UUID correlationId = UUID.randomUUID();
        ApiException third = http(502, "lb blip 3");
        when(documentApi.getDocumentProcessingResultByCorrelationId(correlationId))
                .thenThrow(http(502, "lb blip 1"))
                .thenThrow(http(502, "lb blip 2"))
                .thenThrow(third);

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.waitForProcessingResult(correlationId, options().build()));

        assertSame(third, thrown);
        verify(documentApi, times(3)).getDocumentProcessingResultByCorrelationId(correlationId);
    }

    @Test
    void processing_nullIdIsRejectedBeforeAnyRequest() {
        assertThrows(IllegalArgumentException.class, () -> client.waitForProcessingResult(null));
        verifyNoInteractions(documentApi);
    }

    // -- waitForIndexingReady ---------------------------------------------------

    @Test
    void indexing_sendsAStructuredQueryForTheExactScope() throws Exception {
        when(retrievalApi.retrievalQuery(any())).thenReturn(query(IndexingStateEnum.READY));

        client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build());

        ArgumentCaptor<RetrievalQueryInDTO> captor = ArgumentCaptor.forClass(RetrievalQueryInDTO.class);
        verify(retrievalApi).retrievalQuery(captor.capture());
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
    void indexing_preparingIsWaitedOutUntilReady() throws Exception {
        RetrievalQueryOutDTO ready = query(IndexingStateEnum.READY);
        when(retrievalApi.retrievalQuery(any()))
                .thenReturn(query(IndexingStateEnum.PREPARING))
                .thenReturn(query(IndexingStateEnum.PREPARING))
                .thenReturn(ready);

        QueryMetaDTO meta = client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build());

        assertSame(ready.getMeta(), meta);
        verify(retrievalApi, times(3)).retrievalQuery(any());
        assertEquals(Arrays.asList(2000L, 3000L, 4500L), sleeper.sleeps);
    }

    @Test
    void indexing_unavailableRaisesAtOnce() throws Exception {
        RetrievalQueryOutDTO unavailable = query(IndexingStateEnum.UNAVAILABLE);
        when(retrievalApi.retrievalQuery(any())).thenReturn(unavailable);

        GeminaIndexingException error = assertThrows(GeminaIndexingException.class,
                () -> client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build()));

        assertEquals(GeminaIndexingReason.UNAVAILABLE, error.getReason());
        assertEquals(EXTERNAL_ID, error.getExternalId());
        assertEquals(END_USER_ID, error.getEndUserId());
        assertSame(unavailable.getMeta(), error.getLastMeta());
        assertTrue(error.getMessage().contains(EXTERNAL_ID), error.getMessage());
        verify(retrievalApi, times(1)).retrievalQuery(any());
    }

    @Test
    void indexing_noStateRaisesAtOnceAndSaysWhy() throws Exception {
        RetrievalQueryOutDTO noState = query(null);
        when(retrievalApi.retrievalQuery(any())).thenReturn(noState);

        GeminaIndexingException error = assertThrows(GeminaIndexingException.class,
                () -> client.waitForIndexingReady(EXTERNAL_ID, null, options().build()));

        assertEquals(GeminaIndexingReason.NO_STATE, error.getReason());
        assertNull(error.getEndUserId());
        assertSame(noState.getMeta(), error.getLastMeta());
        assertTrue(error.getMessage().contains("endUserId"), error.getMessage());
        verify(retrievalApi, times(1)).retrievalQuery(any());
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
        RetrievalQueryOutDTO second = query(IndexingStateEnum.PREPARING);
        when(retrievalApi.retrievalQuery(any()))
                .thenReturn(query(IndexingStateEnum.PREPARING))
                .thenReturn(second);

        GeminaIndexingException error = assertThrows(GeminaIndexingException.class,
                () -> client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().timeoutSeconds(4.9).build()));

        assertEquals(GeminaIndexingReason.TIMEOUT, error.getReason());
        assertEquals(EXTERNAL_ID, error.getExternalId());
        assertEquals(END_USER_ID, error.getEndUserId());
        assertSame(second.getMeta(), error.getLastMeta());
        assertTrue(error.getMessage().contains(EXTERNAL_ID) && error.getMessage().contains(END_USER_ID),
                error.getMessage());
        assertEquals(Arrays.asList(2000L, 3000L), sleeper.sleeps);
    }

    @Test
    void indexing_aBlipIsRetriedOnTheSameSchedule() throws Exception {
        RetrievalQueryOutDTO ready = query(IndexingStateEnum.READY);
        when(retrievalApi.retrievalQuery(any()))
                .thenThrow(http(503, "upstream connect error"))
                .thenReturn(ready);

        QueryMetaDTO meta = client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build());

        assertSame(ready.getMeta(), meta);
        assertEquals(Arrays.asList(2000L, 3000L), sleeper.sleeps);
    }

    @Test
    void indexing_threeConsecutiveFailuresRethrowTheLastUnchanged() throws Exception {
        ApiException third = http(429, "{\"status\":\"failed\",\"errors\":[{\"error_code\":\"RATE_LIMITED\"}]}");
        when(retrievalApi.retrievalQuery(any()))
                .thenThrow(http(429, "first"))
                .thenThrow(http(429, "second"))
                .thenThrow(third);

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.waitForIndexingReady(EXTERNAL_ID, END_USER_ID, options().build()));

        assertSame(third, thrown);
        verify(retrievalApi, times(3)).retrievalQuery(any());
    }

    @Test
    void indexing_emptyExternalIdIsRejectedBeforeAnyRequest() {
        assertThrows(IllegalArgumentException.class, () -> client.waitForIndexingReady("", END_USER_ID));
        assertThrows(IllegalArgumentException.class, () -> client.waitForIndexingReady(null, END_USER_ID));
        verifyNoInteractions(retrievalApi);
    }
}
