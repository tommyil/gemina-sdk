package co.gemina.sdk;

/**
 * Base exception for errors raised by the hand-written Gemina SDK layer
 * (e.g. malformed server responses during polling).
 *
 * <p>Transport/HTTP errors from the generated client pass through unwrapped as
 * {@link co.gemina.sdk.generated.ApiException}.</p>
 */
public class GeminaException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    private final Integer httpStatus;
    private final String responseBody;

    public GeminaException(String message) {
        super(message);
        this.httpStatus = null;
        this.responseBody = null;
    }

    public GeminaException(String message, Throwable cause) {
        super(message, cause);
        this.httpStatus = null;
        this.responseBody = null;
    }

    /**
     * An error raised for an HTTP response the helper read.
     *
     * @param httpStatus   the response's HTTP status
     * @param responseBody the response's body, exactly as received
     * @param cause        the underlying cause, or {@code null}
     */
    public GeminaException(String message, int httpStatus, String responseBody, Throwable cause) {
        super(message, cause);
        this.httpStatus = httpStatus;
        this.responseBody = responseBody;
    }

    /**
     * The HTTP status of the response this error was raised for, when the
     * helper read one ({@link GeminaClient#submitDocument}'s processing and
     * malformed-response errors); {@code null} otherwise.
     */
    public Integer getHttpStatus() {
        return httpStatus;
    }

    /** That response's body, exactly as received; {@code null} when {@link #getHttpStatus()} is. */
    public String getResponseBody() {
        return responseBody;
    }
}
