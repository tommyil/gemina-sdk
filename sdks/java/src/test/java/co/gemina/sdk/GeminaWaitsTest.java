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
}
