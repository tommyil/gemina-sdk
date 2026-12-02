package co.gemina.sdk;

import java.util.UUID;

import co.gemina.sdk.generated.model.DocumentProcessingResultOutDTO;

/**
 * Thrown by {@link GeminaClient#processDocument},
 * {@link GeminaClient#addExtractionsAndWait} and
 * {@link GeminaClient#waitForProcessingResult} when the overall polling
 * deadline ({@code timeoutSeconds}) passes before the document reaches a
 * terminal status. Carries the {@code correlationId} and the last seen result,
 * so callers can resume waiting with
 * {@code client.waitForProcessingResult(e.getCorrelationId())}. When the wait
 * ended on a request that failed at the deadline (cut off by it, say), that
 * failure is the cause.
 */
public class GeminaTimeoutException extends GeminaException {

    private static final long serialVersionUID = 1L;

    private final UUID correlationId;
    private final transient DocumentProcessingResultOutDTO lastResult;

    public GeminaTimeoutException(UUID correlationId, DocumentProcessingResultOutDTO lastResult) {
        super("Timed out waiting for document processing to complete (correlationId=" + correlationId
                + "); call waitForProcessingResult(correlationId) to resume waiting");
        this.correlationId = correlationId;
        this.lastResult = lastResult;
    }

    /** Correlation id of the in-flight processing request: pass it to {@code waitForProcessingResult} to resume. */
    public UUID getCorrelationId() {
        return correlationId;
    }

    /** The last (non-terminal) result seen before the deadline, or {@code null}. */
    public DocumentProcessingResultOutDTO getLastResult() {
        return lastResult;
    }
}
