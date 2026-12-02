package co.gemina.sdk;

/** The values of {@link GeminaIndexingException#getReason()}. */
public final class GeminaIndexingReason {

    /**
     * Readiness failed for the scope (a failed extraction, no indexable content, or indexing
     * skipped). Ordinary search over results already indexed may still work.
     */
    public static final String UNAVAILABLE = "unavailable";

    /**
     * The query reported no {@code indexingState}: the API reports one only for an exact
     * {@code externalId} with an {@code endUserId}, given as the argument or pinned by a session token.
     */
    public static final String NO_STATE = "no_state";

    /** The query reported an {@code indexingState} this SDK doesn't know. */
    public static final String UNKNOWN_STATE = "unknown_state";

    /** The scope was still {@code preparing} when the deadline passed. */
    public static final String TIMEOUT = "timeout";

    private GeminaIndexingReason() {
    }
}
