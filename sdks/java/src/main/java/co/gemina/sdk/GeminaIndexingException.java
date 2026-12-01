package co.gemina.sdk;

import co.gemina.sdk.generated.model.QueryMetaDTO;

/**
 * Thrown by {@link GeminaClient#waitForIndexingReady} when the retrieval scope
 * (an exact {@code externalId} and {@code endUserId}) is not searchable:
 * {@link #getReason()} says why, one of the {@link GeminaIndexingReason}
 * constants.
 */
public class GeminaIndexingException extends GeminaException {

    private static final long serialVersionUID = 1L;

    private final String reason;
    private final String externalId;
    private final String endUserId;
    private final transient QueryMetaDTO lastMeta;

    public GeminaIndexingException(String reason, String message, String externalId, String endUserId,
            QueryMetaDTO lastMeta) {
        super(message);
        this.reason = reason;
        this.externalId = externalId;
        this.endUserId = endUserId;
        this.lastMeta = lastMeta;
    }

    /**
     * Why the wait ended: {@code unavailable}, {@code no_state},
     * {@code unknown_state} or {@code timeout}, the constants of
     * {@link GeminaIndexingReason}.
     */
    public String getReason() {
        return reason;
    }

    /** The {@code externalId} the wait was for. */
    public String getExternalId() {
        return externalId;
    }

    /** The {@code endUserId} the wait was for, or {@code null} when a pinned session token supplied it. */
    public String getEndUserId() {
        return endUserId;
    }

    /**
     * The query meta this error was raised for; for {@code timeout}, the last
     * one polled, or {@code null} when no query succeeded.
     */
    public QueryMetaDTO getLastMeta() {
        return lastMeta;
    }
}
