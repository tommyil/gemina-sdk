package co.gemina.sdk;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.same;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import java.lang.reflect.Type;
import java.util.Collections;

import org.mockito.stubbing.OngoingStubbing;

import co.gemina.sdk.generated.ApiClient;
import co.gemina.sdk.generated.ApiException;
import co.gemina.sdk.generated.ApiResponse;
import co.gemina.sdk.generated.api.DocumentApi;
import co.gemina.sdk.generated.api.RetrievalApi;

import okio.Timeout;

/**
 * The waits' requests on a mocked API group. A wait builds each request with
 * the group's generated {@code …Call} builder, bounds it by the time left,
 * and sends it through the group's {@link ApiClient}; here the builder hands
 * out one mocked call and a mocked client answers it, so a test scripts the
 * answers with {@link #whenSent()} and counts requests on the builder.
 */
final class MockedPolls {

    final ApiClient client = mock(ApiClient.class);
    final okhttp3.Call call = mock(okhttp3.Call.class);
    /** The call's timeout: what the last request was bounded by. */
    final Timeout timeout = new Timeout();

    private MockedPolls() {
        when(call.timeout()).thenReturn(timeout);
    }

    /** {@code GET /v1/documents/results/{correlationId}} on {@code documentApi}. */
    static MockedPolls results(DocumentApi documentApi) throws ApiException {
        MockedPolls polls = new MockedPolls();
        when(documentApi.getApiClient()).thenReturn(polls.client);
        when(documentApi.getDocumentProcessingResultByCorrelationIdCall(any(), any())).thenReturn(polls.call);
        return polls;
    }

    /** {@code POST /v1/retrieval/query} on {@code retrievalApi}. */
    static MockedPolls queries(RetrievalApi retrievalApi) throws ApiException {
        MockedPolls polls = new MockedPolls();
        when(retrievalApi.getApiClient()).thenReturn(polls.client);
        when(retrievalApi.retrievalQueryCall(any(), any())).thenReturn(polls.call);
        return polls;
    }

    /** Stubs the answers to the requests, in order. */
    OngoingStubbing<ApiResponse<Object>> whenSent() throws ApiException {
        return when(client.<Object>execute(same(call), any(Type.class)));
    }

    /** A 200 answer whose body the generated client read as {@code data}. */
    static ApiResponse<Object> ok(Object data) {
        return new ApiResponse<Object>(200, Collections.emptyMap(), data);
    }
}
