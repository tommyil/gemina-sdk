package co.gemina.sdk;

import co.gemina.sdk.generated.model.DocumentProcessingResultOutDTO;

/**
 * Thrown by {@link GeminaClient#processDocument} and
 * {@link GeminaClient#submitDocument} when the document reaches the terminal
 * {@code failed} status. The full result is attached: its {@code errors} list
 * has the details (each entry's {@code error_code} and {@code description}),
 * and {@code getMeta().getCorrelationId()} the request's id when the API sent
 * one.
 */
public class GeminaProcessingException extends GeminaException {

    private static final long serialVersionUID = 1L;

    private final transient DocumentProcessingResultOutDTO result;

    public GeminaProcessingException(DocumentProcessingResultOutDTO result) {
        super(buildMessage(result));
        this.result = result;
    }

    /**
     * The failed result and the HTTP response it was read from.
     *
     * @param httpStatus   the response's HTTP status
     * @param responseBody the response's body, exactly as received
     * @param cause        the underlying cause, or {@code null}
     */
    public GeminaProcessingException(DocumentProcessingResultOutDTO result, int httpStatus, String responseBody,
            Throwable cause) {
        super(buildMessage(result), httpStatus, responseBody, cause);
        this.result = result;
    }

    /** The full terminal {@code failed} result, including its {@code errors} list. */
    public DocumentProcessingResultOutDTO getResult() {
        return result;
    }

    private static String buildMessage(DocumentProcessingResultOutDTO result) {
        int errorCount = result != null && result.getErrors() != null ? result.getErrors().size() : 0;
        return "Document processing failed (" + errorCount
                + " error(s) reported — see getResult().getErrors() for details)";
    }
}
