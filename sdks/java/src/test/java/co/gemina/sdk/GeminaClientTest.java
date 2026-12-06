package co.gemina.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.io.File;
import java.io.IOException;
import java.net.URI;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Random;
import java.util.UUID;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.mockito.stubbing.OngoingStubbing;

import com.google.gson.JsonNull;
import com.google.gson.JsonObject;

import co.gemina.sdk.generated.ApiException;
import co.gemina.sdk.generated.JSON;
import co.gemina.sdk.generated.api.DocumentApi;
import co.gemina.sdk.generated.model.CreatedWebhookEndpointOutDTO;
import co.gemina.sdk.generated.model.DocumentProcessingMetaOutDTO;
import co.gemina.sdk.generated.model.DocumentProcessingResultOutDTO;
import co.gemina.sdk.generated.model.UploadExtractionTypeEnum;
import co.gemina.sdk.generated.model.ResponseStatus;
import co.gemina.sdk.generated.model.WebDocumentUploadInDTO;
import co.gemina.sdk.generated.model.WebhookEndpointCreateInDTO;

import okhttp3.MediaType;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * Contract §3 unit tests — mocked at the generated-API boundary, no network,
 * no real waiting (recording no-op {@link Sleeper}).
 */
class GeminaClientTest {

    private static final List<UploadExtractionTypeEnum> TYPES =
            Collections.singletonList(UploadExtractionTypeEnum.INVOICE_HEADERS);

    private GeminaClient client;
    private DocumentApi documentApi;
    private okhttp3.Call submitCall;
    private MockedPolls results;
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
        @Override
        public double nextDouble() {
            return 0.5;
        }
    }

    private static DocumentProcessingResultOutDTO result(ResponseStatus status, UUID correlationId) {
        return new DocumentProcessingResultOutDTO()
                .status(status)
                .meta(new DocumentProcessingMetaOutDTO().correlationId(correlationId));
    }

    /**
     * The submit's answers, in order. processDocument submits as submitDocument
     * does: it builds the call with the document group's {@code create...Call}
     * builder and reads the response itself.
     */
    private OngoingStubbing<Response> whenSubmitted() throws IOException {
        return when(submitCall.execute());
    }

    private static Response reply(int status, String json) {
        return new Response.Builder()
                .request(new Request.Builder().url("http://localhost:1/").build())
                .protocol(Protocol.HTTP_1_1)
                .code(status)
                .message("HTTP " + status)
                .body(ResponseBody.create(json, MediaType.get("application/json")))
                .build();
    }

    /** A 202 whose body is {@code result} as the API serializes it ({@code data} always present). */
    private static Response accepted(DocumentProcessingResultOutDTO result) {
        JsonObject body = JSON.getGson().toJsonTree(result).getAsJsonObject();
        if (!body.has("data")) {
            body.add("data", JsonNull.INSTANCE);
        }
        return reply(202, body.toString());
    }

    private ProcessDocumentOptions.Builder options() {
        return ProcessDocumentOptions.builder()
                .sleeper(sleeper)
                .random(new MidpointRandom());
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
        results = MockedPolls.results(documentApi);
        submitCall = mock(okhttp3.Call.class);
        when(documentApi.createDocumentProcessingRequestCall(any(), any(), any(), any(), any(), any(), any(), any(),
                any(), any(), any())).thenReturn(submitCall);
        when(documentApi.createWebDocumentProcessingRequestCall(any(), any())).thenReturn(submitCall);
        client.setDocumentsApi(documentApi);
        sleeper = new RecordingSleeper();
    }

    @Test
    void happyPath_twoNonTerminalPollsThenSuccess() throws Exception {
        UUID correlationId = UUID.randomUUID();
        File file = new File("invoice.png");
        DocumentProcessingResultOutDTO success = result(ResponseStatus.SUCCESS, correlationId);

        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.PENDING, correlationId)));
        results.whenSent()
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.IN_PROCESS, correlationId)))
                .thenReturn(MockedPolls.ok(success));

        DocumentProcessingResultOutDTO returned = client.processDocument(
                GeminaDocumentSource.fromFile(file), TYPES, options().build());

        assertSame(success, returned);
        assertEquals(ResponseStatus.SUCCESS, returned.getStatus());
        verify(documentApi, times(3)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
        verify(documentApi).createDocumentProcessingRequestCall(
                anyString(), eq(TYPES), eq(file), isNull(), isNull(), isNull(),
                isNull(), isNull(), isNull(), isNull(), isNull());
        assertEquals(3, sleeper.sleeps.size());
    }

    @Test
    void terminalOnSubmit_returnsWithoutPolling() throws Exception {
        DocumentProcessingResultOutDTO partial = result(ResponseStatus.PARTIAL, UUID.randomUUID());
        whenSubmitted()
                .thenReturn(accepted(partial));

        DocumentProcessingResultOutDTO returned = client.processDocument(
                GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES, options().build());

        assertEquals(partial, returned);
        verify(documentApi, never()).getDocumentProcessingResultByCorrelationIdCall(any(), any());
        assertTrue(sleeper.sleeps.isEmpty());
    }

    @Test
    void failedStatus_throwsProcessingExceptionCarryingResult() throws Exception {
        UUID correlationId = UUID.randomUUID();
        DocumentProcessingResultOutDTO failed = result(ResponseStatus.FAILED, correlationId)
                .errors(Collections.singletonList(
                        Collections.singletonMap("message", (Object) "could not read document")));

        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.PENDING, correlationId)));
        results.whenSent()
                .thenReturn(MockedPolls.ok(failed));

        GeminaProcessingException exception = assertThrows(GeminaProcessingException.class,
                () -> client.processDocument(
                        GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES, options().build()));

        assertSame(failed, exception.getResult());
        assertEquals(1, exception.getResult().getErrors().size());
    }

    @Test
    void timeout_throwsTimeoutExceptionWithCorrelationIdAndLastResult() throws Exception {
        UUID correlationId = UUID.randomUUID();
        DocumentProcessingResultOutDTO pending = result(ResponseStatus.PENDING, correlationId);

        whenSubmitted()
                .thenReturn(accepted(pending));
        results.whenSent()
                .thenReturn(MockedPolls.ok(pending)); // never terminal

        // Jitter fixed at 1.0 -> waits 2000, then the 2900 ms left of the 4.9 s.
        GeminaTimeoutException exception = assertThrows(GeminaTimeoutException.class,
                () -> client.processDocument(
                        GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES,
                        options().timeoutSeconds(4.9).build()));

        assertEquals(correlationId, exception.getCorrelationId());
        assertNotNull(exception.getLastResult());
        assertEquals(ResponseStatus.PENDING, exception.getLastResult().getStatus());
        assertCutSecondWait(sleeper.sleeps);
    }

    @Test
    void backoffSchedule_growsByOnePointFiveCappedAt15sExactWithoutJitter() throws Exception {
        UUID correlationId = UUID.randomUUID();

        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.PENDING, correlationId)));
        results.whenSent()
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.SUCCESS, correlationId)));

        client.processDocument(
                GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES,
                options().timeoutSeconds(3600).build());

        // Nominal schedule with jitter factor pinned to 1.0: x1.5 growth, capped at 15000.
        assertEquals(
                Arrays.asList(2000L, 3000L, 4500L, 6750L, 10125L, 15000L, 15000L),
                sleeper.sleeps);
    }

    @Test
    void backoffSchedule_jitterStaysWithinBoundsWithSeededRandom() throws Exception {
        UUID correlationId = UUID.randomUUID();

        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.PENDING, correlationId)));
        results.whenSent()
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.PENDING, correlationId)))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.SUCCESS, correlationId)));

        client.processDocument(
                GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES,
                options().random(new Random(1234L)).timeoutSeconds(3600).build());

        long[] nominal = {2000L, 3000L, 4500L, 6750L, 10125L, 15000L, 15000L};
        assertEquals(nominal.length, sleeper.sleeps.size());
        for (int i = 0; i < nominal.length; i++) {
            long actual = sleeper.sleeps.get(i);
            long low = Math.round(nominal[i] * 0.8);
            long high = Math.round(nominal[i] * 1.2);
            assertTrue(actual >= low && actual <= high,
                    "sleep[" + i + "]=" + actual + " outside jitter bounds [" + low + ", " + high + "]");
        }
    }

    @Test
    void urlSource_routesToWebEndpointWithSubmissionOptions() throws Exception {
        UUID correlationId = UUID.randomUUID();
        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.PENDING, correlationId)));
        results.whenSent()
                .thenReturn(MockedPolls.ok(result(ResponseStatus.SUCCESS, correlationId)));

        DocumentProcessingResultOutDTO returned = client.processDocument(
                GeminaDocumentSource.fromUrl("https://example.com/invoice.pdf"), TYPES,
                options().externalId("invoice-42").endUserId("end-user-7").build());

        assertEquals(ResponseStatus.SUCCESS, returned.getStatus());
        ArgumentCaptor<WebDocumentUploadInDTO> captor =
                ArgumentCaptor.forClass(WebDocumentUploadInDTO.class);
        verify(documentApi).createWebDocumentProcessingRequestCall(captor.capture(), isNull());
        WebDocumentUploadInDTO body = captor.getValue();
        assertEquals(URI.create("https://example.com/invoice.pdf"), body.getUrl());
        assertEquals("invoice-42", body.getExternalId());
        assertEquals(TYPES, body.getExtractionTypes());
        assertEquals("end-user-7", body.getEndUserId());
        verify(documentApi, never()).createDocumentProcessingRequestCall(
                anyString(), anyList(), any(File.class), any(), any(), any(),
                any(), any(), any(), any(), any());
    }

    @Test
    void nonTerminalSubmitWithoutCorrelationId_throwsGeminaException() throws Exception {
        DocumentProcessingResultOutDTO malformed = new DocumentProcessingResultOutDTO()
                .status(ResponseStatus.PENDING)
                .meta(new DocumentProcessingMetaOutDTO()); // no correlationId

        whenSubmitted()
                .thenReturn(accepted(malformed));

        assertThrows(GeminaException.class,
                () -> client.processDocument(
                        GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES, options().build()));
        verify(documentApi, never()).getDocumentProcessingResultByCorrelationIdCall(any(), any());
    }

    /** HTTP 500 whose body IS a failed DocumentProcessingResultOutDTO (API behavior for terminal failures). */
    private static String failedResultJson(UUID correlationId) {
        return "{\"data\":null,"
                + "\"errors\":[{\"message\":\"processing blew up\"}],"
                + "\"meta\":{\"correlationId\":\"" + correlationId + "\"},"
                + "\"status\":\"failed\"}";
    }

    private static ApiException http500(String body) {
        return new ApiException("Internal Server Error", 500,
                Collections.<String, List<String>>emptyMap(), body);
    }

    @Test
    void failedResultServedAs500OnPoll_throwsProcessingExceptionWithParsedResult() throws Exception {
        UUID correlationId = UUID.randomUUID();

        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.PENDING, correlationId)));
        results.whenSent()
                .thenThrow(http500(failedResultJson(correlationId)));

        GeminaProcessingException exception = assertThrows(GeminaProcessingException.class,
                () -> client.processDocument(
                        GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES, options().build()));

        assertEquals(ResponseStatus.FAILED, exception.getResult().getStatus());
        assertEquals(correlationId, exception.getResult().getMeta().getCorrelationId());
        assertEquals(1, exception.getResult().getErrors().size());
        assertEquals("processing blew up", exception.getResult().getErrors().get(0).get("message"));
        // A failed-result body is terminal — never treated as transient, no retry.
        verify(documentApi, times(1)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
    }

    @Test
    void transientPollErrorsThenSuccess_retriesOnSameBackoffSchedule() throws Exception {
        UUID correlationId = UUID.randomUUID();
        DocumentProcessingResultOutDTO success = result(ResponseStatus.SUCCESS, correlationId);

        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.PENDING, correlationId)));
        results.whenSent()
                .thenThrow(http500("upstream connect error"))
                .thenThrow(http500("upstream connect error"))
                .thenReturn(MockedPolls.ok(success));

        DocumentProcessingResultOutDTO returned = client.processDocument(
                GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES, options().build());

        assertSame(success, returned);
        verify(documentApi, times(3)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
        // Backoff keeps growing x1.5 across the failed attempts (jitter pinned to 1.0).
        assertEquals(Arrays.asList(2000L, 3000L, 4500L), sleeper.sleeps);
    }

    @Test
    void threeConsecutiveTransientPollErrors_rethrowsLastErrorUnchanged() throws Exception {
        UUID correlationId = UUID.randomUUID();
        ApiException first = http500("blip 1");
        ApiException second = http500("blip 2");
        ApiException third = http500("blip 3");

        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.PENDING, correlationId)));
        results.whenSent()
                .thenThrow(first)
                .thenThrow(second)
                .thenThrow(third);

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.processDocument(
                        GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES, options().build()));

        assertSame(third, thrown);
        verify(documentApi, times(3)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
    }

    @Test
    void transientPollFailureCounter_resetsAfterSuccessfulPoll() throws Exception {
        UUID correlationId = UUID.randomUUID();
        DocumentProcessingResultOutDTO success = result(ResponseStatus.SUCCESS, correlationId);

        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.PENDING, correlationId)));
        // 2 failures, a successful (non-terminal) poll resets the counter,
        // then 2 more failures — never 3 consecutive — then success.
        results.whenSent()
                .thenThrow(http500("blip 1"))
                .thenThrow(http500("blip 2"))
                .thenReturn(MockedPolls.ok(result(ResponseStatus.IN_PROCESS, correlationId)))
                .thenThrow(http500("blip 3"))
                .thenThrow(http500("blip 4"))
                .thenReturn(MockedPolls.ok(success));

        DocumentProcessingResultOutDTO returned = client.processDocument(
                GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES, options().build());

        assertSame(success, returned);
        verify(documentApi, times(6)).getDocumentProcessingResultByCorrelationIdCall(correlationId, null);
        assertEquals(Arrays.asList(2000L, 3000L, 4500L, 6750L, 10125L, 15000L), sleeper.sleeps);
    }

    @Test
    void failedResultServedAs500OnSubmit_throwsProcessingExceptionWithParsedResult() throws Exception {
        UUID correlationId = UUID.randomUUID();

        whenSubmitted()
                .thenReturn(reply(500, failedResultJson(correlationId)));

        GeminaProcessingException exception = assertThrows(GeminaProcessingException.class,
                () -> client.processDocument(
                        GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES, options().build()));

        assertEquals(ResponseStatus.FAILED, exception.getResult().getStatus());
        verify(documentApi, never()).getDocumentProcessingResultByCorrelationIdCall(any(), any());
    }

    @Test
    void plainHttp500OnPoll_rethrowsOriginalApiExceptionUnchanged() throws Exception {
        UUID correlationId = UUID.randomUUID();
        ApiException plainError = http500("{\"detail\":\"upstream blew up\"}");

        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.PENDING, correlationId)));
        results.whenSent()
                .thenThrow(plainError);

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.processDocument(
                        GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES, options().build()));

        assertSame(plainError, thrown);
    }

    @Test
    void errorBodyParseableButNotFailed_rethrowsOriginalApiException() throws Exception {
        UUID correlationId = UUID.randomUUID();
        // Parseable as a result DTO but NOT status=failed -> must pass through unchanged.
        ApiException oddError = http500("{\"data\":null,\"meta\":{\"correlationId\":\""
                + correlationId + "\"},\"status\":\"pending\"}");

        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.PENDING, correlationId)));
        results.whenSent()
                .thenThrow(oddError);

        ApiException thrown = assertThrows(ApiException.class,
                () -> client.processDocument(
                        GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES, options().build()));

        assertSame(oddError, thrown);
    }

    @Test
    void emptyExtractionTypes_rejected() {
        assertThrows(IllegalArgumentException.class,
                () -> client.processDocument(
                        GeminaDocumentSource.fromFile(new File("invoice.png")),
                        Collections.<UploadExtractionTypeEnum>emptyList(), options().build()));
    }

    @Test
    void fileSubmit_generatesExternalIdWhenUnset() throws Exception {
        UUID correlationId = UUID.randomUUID();
        whenSubmitted()
                .thenReturn(accepted(result(ResponseStatus.SUCCESS, correlationId)));

        client.processDocument(GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES,
                options().build());

        ArgumentCaptor<String> externalId = ArgumentCaptor.forClass(String.class);
        verify(documentApi).createDocumentProcessingRequestCall(
                externalId.capture(), anyList(), any(File.class), isNull(), isNull(), isNull(),
                isNull(), isNull(), isNull(), isNull(), isNull());
        // Auto-generated external id is a UUID string (parseable, 36 chars).
        assertEquals(36, externalId.getValue().length());
        UUID.fromString(externalId.getValue());
    }

    @Test
    void guard_slowSubmitTimesOutAgainstTheDeadlineThatStartedBeforeIt() throws Exception {
        // The deadline starts before the submit, so a submit slower than the
        // whole timeout leaves no time to poll: the timeout carries the
        // accepted result, and neither a wait nor a poll happens.
        UUID correlationId = UUID.randomUUID();
        DocumentProcessingResultOutDTO accepted = result(ResponseStatus.IN_PROCESS, correlationId);
        whenSubmitted()
                .thenAnswer(invocation -> {
                    Thread.sleep(300);
                    return accepted(accepted);
                });

        GeminaTimeoutException timeout = assertThrows(GeminaTimeoutException.class,
                () -> client.processDocument(GeminaDocumentSource.fromFile(new File("invoice.png")), TYPES,
                        options().timeoutSeconds(0.2).build()));

        assertEquals(correlationId, timeout.getCorrelationId());
        assertEquals(accepted, timeout.getLastResult());
        assertTrue(sleeper.sleeps.isEmpty());
        verify(documentApi, never()).getDocumentProcessingResultByCorrelationIdCall(any(), any());
    }

    @Test
    void webhooksGroupIsTheGeneratedApiAndIsCached() {
        GeminaClient client = new GeminaClient("my-key");
        co.gemina.sdk.generated.api.WebhooksApi webhooks = client.webhooks();
        assertNotNull(webhooks);
        assertSame(webhooks, client.webhooks());
        assertSame(client.getApiClient(), webhooks.getApiClient());
    }

    @Test
    void anEndpointCreateWithAFilterSendsTheThreeFieldsByTheirNames() throws Exception {
        UUID keyId = UUID.fromString("0d3c1e52-58f1-4c0c-a7de-0d0a3a1b2c3d");
        String created = "{\"id\":\"5f2b7c1e-2b6b-4f0e-9a1c-3d4e5f6a7b8c\",\"url\":\"https://example.com/gemina/webhook\","
                + "\"enabled\":true,\"notBefore\":\"2026-12-04T10:00:00Z\",\"secret\":\"whsec_test\",\"scope\":\"selected\","
                + "\"apiKeyIds\":[\"" + keyId + "\"],\"includeConnectedApps\":true,\"disabledReason\":null}";
        try (CaptureServer server = CaptureServer.start(request -> new CaptureServer.Response(201, created))) {
            GeminaClient client = GeminaClient.withSessionToken("account-login-jwt", server.url());

            CreatedWebhookEndpointOutDTO endpoint = client.webhooks().createWebhookEndpoint(new WebhookEndpointCreateInDTO()
                    .url("https://example.com/gemina/webhook")
                    .scope(WebhookEndpointCreateInDTO.ScopeEnum.SELECTED)
                    .apiKeyIds(Collections.singletonList(keyId))
                    .includeConnectedApps(true));

            assertEquals(1, server.requests().size());
            CaptureServer.Request request = server.requests().get(0);
            assertEquals("POST", request.method);
            assertEquals("/api/v1/webhooks/endpoints", request.path);
            JsonObject sent = com.google.gson.JsonParser.parseString(request.bodyText()).getAsJsonObject();
            assertEquals("selected", sent.get("scope").getAsString());
            assertEquals(1, sent.getAsJsonArray("apiKeyIds").size());
            assertEquals(keyId.toString(), sent.getAsJsonArray("apiKeyIds").get(0).getAsString());
            assertTrue(sent.get("includeConnectedApps").getAsBoolean());
            assertEquals("https://example.com/gemina/webhook", sent.get("url").getAsString());

            assertEquals(CreatedWebhookEndpointOutDTO.ScopeEnum.SELECTED, endpoint.getScope());
            assertEquals(Collections.singletonList(keyId), endpoint.getApiKeyIds());
            assertTrue(endpoint.getIncludeConnectedApps());
            assertEquals("whsec_test", endpoint.getSecret());
        }
    }
}
