package co.gemina.sdk;

import java.io.IOException;
import java.time.DateTimeException;
import java.util.List;
import java.util.Map;

import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParseException;
import com.google.gson.JsonParser;

import co.gemina.sdk.generated.ApiException;
import co.gemina.sdk.generated.JSON;
import co.gemina.sdk.generated.model.DocumentAddExtractionsOutDTO;
import co.gemina.sdk.generated.model.DocumentProcessingResultOutDTO;
import co.gemina.sdk.generated.model.ResponseStatus;

import okhttp3.Call;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * {@link GeminaClient#submitDocument}'s rule for a submit response (contract
 * §2), read from the body as received, before the result model reads it.
 * {@link GeminaClient#processDocument} submits through it too, and its poll
 * reads an error body with {@link #isLookupFailure} and {@link #failedPollResult}.
 * {@link GeminaClient#addExtractionsAndWait}'s add-on POST is read by
 * {@link #acceptAddExtractions}.
 */
final class SubmitResponses {

    /** The API's error code for a correlation that is missing or not the caller's. */
    private static final String CORRELATION_NOT_FOUND = "CORRELATION_NOT_FOUND_ERROR";

    private SubmitResponses() {
    }

    /** One submit response as received: its status, reason phrase, headers and body. */
    static final class SubmitResponse {
        final int status;
        final String message;
        final Map<String, List<String>> headers;
        final String body;

        SubmitResponse(int status, String message, Map<String, List<String>> headers, String body) {
            this.status = status;
            this.message = message;
            this.headers = headers;
            this.body = body;
        }
    }

    /**
     * Executes the generated submit call and reads its whole response,
     * whatever its status. An I/O failure is raised as {@link ApiException},
     * as the generated client raises it: with no response, it wraps the
     * cause alone; when the body fails mid-read, it also keeps the
     * response's status and headers.
     */
    static SubmitResponse execute(Call call) throws ApiException {
        try (Response response = call.execute()) {
            ResponseBody body = response.body();
            String text;
            try {
                text = body == null ? null : body.string();
            } catch (IOException e) {
                throw new ApiException(response.message(), e, response.code(), response.headers().toMultimap());
            }
            return new SubmitResponse(response.code(), response.message(), response.headers().toMultimap(), text);
        } catch (IOException e) {
            throw new ApiException(e);
        }
    }

    /**
     * The accepted result of {@code response}, or the error it stands for. The
     * API's failed envelope raises {@link GeminaProcessingException} (outside
     * 200–299, its cause is the {@link ApiException} the generated client
     * builds for the response); any other status outside 200–299 raises that
     * {@link ApiException}; a 2xx body that is not a JSON object, says
     * {@code failed}, or can't be read as a result raises the
     * malformed-response {@link GeminaException}. Then the submit rule: the
     * three successful terminal statuses return, and every other status needs
     * {@code meta.correlationId}.
     */
    static DocumentProcessingResultOutDTO accept(SubmitResponse response) throws ApiException {
        ApiException httpError = httpError(response);
        GeminaException failure = failedEnvelopeError(response.status, response.body, httpError);
        if (failure != null) {
            throw failure;
        }
        if (httpError != null) {
            throw httpError;
        }

        JsonObject body = parseObject(response.body);
        if (body == null) {
            throw malformed("the submit response body is not a JSON object", response, null);
        }
        if (isFailed(body)) {
            throw malformed("a failed submit response without an errors list of objects", response, null);
        }

        DocumentProcessingResultOutDTO result;
        try {
            result = read(body, DocumentProcessingResultOutDTO.class);
        } catch (JsonParseException modelRejected) {
            throw malformed("the result model can't read the submit response", response, modelRejected);
        }

        ResponseStatus status = result.getStatus();
        if (status == ResponseStatus.SUCCESS || status == ResponseStatus.PARTIAL || status == ResponseStatus.EMPTY) {
            return result;
        }
        if (result.getMeta() == null || result.getMeta().getCorrelationId() == null) {
            throw malformed("a submit response with status \"" + status + "\" has no meta.correlationId",
                    response, null);
        }
        return result;
    }

    /**
     * The accepted result of the add-on POST ({@code POST
     * /v1/documents/{documentId}/extractions}). It dispatches async work and
     * never returns a processing result inline, so every status outside
     * 200–299, a failed envelope included, raises the {@link ApiException} the
     * generated client builds for the response (an endpoint rejection: 404,
     * 409, 410, 422, 429). A 2xx body that is not a JSON object, can't be read
     * by the response model, or has no {@code pollCorrelationId} raises the
     * malformed-response {@link GeminaException} with the status and body.
     */
    static DocumentAddExtractionsOutDTO acceptAddExtractions(SubmitResponse response) throws ApiException {
        ApiException rejected = httpError(response);
        if (rejected != null) {
            throw rejected;
        }
        JsonObject body = parseObject(response.body);
        if (body == null) {
            throw malformed("the add-extractions response body is not a JSON object", response, null);
        }
        DocumentAddExtractionsOutDTO accepted;
        try {
            accepted = read(body, DocumentAddExtractionsOutDTO.class);
        } catch (JsonParseException modelRejected) {
            throw malformed("the response model can't read the add-extractions response", response, modelRejected);
        }
        if (accepted.getPollCorrelationId() == null) {
            throw malformed("the add-extractions response has no pollCorrelationId", response, null);
        }
        return accepted;
    }

    /** The generated client's error for a response outside 200–299, or {@code null} for a 2xx. */
    private static ApiException httpError(SubmitResponse response) {
        return response.status < 200 || response.status > 299
                ? new ApiException(response.message, response.status, response.headers, response.body)
                : null;
    }

    /**
     * The error for the API's failed envelope ({@code api_exception_handlers.py}):
     * a JSON object with {@code status: "failed"} and an {@code errors} list of
     * JSON objects, sent with any HTTP status and with {@code meta} null or
     * not. Its result is read from a copy in which a missing {@code data} is
     * null and a missing or null {@code meta} is {@code {}}; the error keeps
     * the body as received. A copy the result model still rejects gives the
     * malformed-response {@link GeminaException} instead. {@code null} for any
     * other body.
     *
     * @param status the response's HTTP status
     * @param body   the response's body, exactly as received, or {@code null}
     * @param cause  the processing error's cause: the generated client's error
     *               for a response outside 200–299, else {@code null}
     */
    private static GeminaException failedEnvelopeError(int status, String body, Throwable cause) {
        JsonObject envelope = parseObject(body);
        if (envelope == null || !isFailed(envelope) || !isListOfObjects(envelope.get("errors"))) {
            return null;
        }

        JsonObject readable = envelope.deepCopy();
        if (!readable.has("data")) {
            readable.add("data", JsonNull.INSTANCE);
        }
        if (!readable.has("meta") || readable.get("meta").isJsonNull()) {
            readable.add("meta", new JsonObject());
        }

        DocumentProcessingResultOutDTO result;
        try {
            result = read(readable, DocumentProcessingResultOutDTO.class);
        } catch (JsonParseException modelRejected) {
            return malformed("the result model can't read the failed submit response", status, body, modelRejected);
        }
        return new GeminaProcessingException(result, status, body, cause);
    }

    /**
     * Whether a poll's error is the API's lookup failure (contract §2 step
     * 4a): HTTP 404 whose body is a JSON object with an {@code errors} list
     * holding an object with {@code error_code} {@code
     * CORRELATION_NOT_FOUND_ERROR}, the answer for a correlation that is
     * missing or not the caller's. It ends the poll at once as that
     * {@link ApiException}. A failed result replayed with HTTP 404 carries its
     * own error codes and stays the processing error; a 404 without the
     * envelope (a proxy's) stays a transient failure.
     */
    static boolean isLookupFailure(ApiException error) {
        if (error.getCode() != 404) {
            return false;
        }
        JsonObject body = parseObject(error.getResponseBody());
        JsonElement errors = body == null ? null : body.get("errors");
        if (errors == null || !errors.isJsonArray()) {
            return false;
        }
        for (JsonElement item : errors.getAsJsonArray()) {
            if (item.isJsonObject() && isString(item.getAsJsonObject().get("error_code"), CORRELATION_NOT_FOUND)) {
                return true;
            }
        }
        return false;
    }

    /**
     * The poll's reading of an error body (contract §2 step 4a): the
     * {@code failed} result it carries, or {@code null} when it is not one, so
     * the poll keeps the generated client's error as a transient failure. The
     * body is read with the result model as it is, and the model requires
     * {@code meta}: the API's failed envelope with {@code meta: null} (a 401
     * or 429 while polling) is not a result, and neither is a {@code failed}
     * body the model can't read.
     *
     * @param body the error response's body, exactly as received, or {@code null}
     */
    static DocumentProcessingResultOutDTO failedPollResult(String body) {
        JsonObject parsed = parseObject(body);
        if (parsed == null || !isFailed(parsed)) {
            return null;
        }
        try {
            return read(parsed, DocumentProcessingResultOutDTO.class);
        } catch (JsonParseException notAResult) {
            return null;
        }
    }

    /**
     * {@code body} read with the response model {@code type}. Every way the model rejects a
     * body surfaces as one {@link JsonParseException}: Gson's own, or one
     * whose cause is what the generated validation threw (an
     * {@link IllegalArgumentException} for a missing or mistyped field, a
     * {@link ClassCastException} for a value of the wrong JSON kind, such as
     * a number where a list belongs) or the date parser's
     * {@link DateTimeException}.
     */
    private static <T> T read(JsonElement body, Class<T> type) {
        try {
            return JSON.getGson().fromJson(body, type);
        } catch (IllegalArgumentException | ClassCastException | DateTimeException modelRejected) {
            throw new JsonParseException(modelRejected);
        }
    }

    private static boolean isFailed(JsonObject body) {
        return isString(body.get("status"), "failed");
    }

    /** Whether {@code value} is the JSON string {@code expected}. */
    private static boolean isString(JsonElement value, String expected) {
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isString()
                && expected.equals(value.getAsString());
    }

    private static boolean isListOfObjects(JsonElement value) {
        if (value == null || !value.isJsonArray()) {
            return false;
        }
        for (JsonElement item : value.getAsJsonArray()) {
            if (!item.isJsonObject()) {
                return false;
            }
        }
        return true;
    }

    /** The body as a JSON object, or {@code null} when it is not JSON or not an object. */
    private static JsonObject parseObject(String body) {
        if (body == null) {
            return null;
        }
        JsonElement parsed;
        try {
            parsed = JsonParser.parseString(body);
        } catch (JsonParseException notJson) {
            return null;
        }
        return parsed.isJsonObject() ? parsed.getAsJsonObject() : null;
    }

    /**
     * The malformed-response error for a response the generated client has
     * already read, so its status and body are not at hand.
     *
     * @param cause the error the response's reading raised, or {@code null}
     */
    static GeminaException malformed(String reason, Throwable cause) {
        return new GeminaException("Malformed server response: " + reason, cause);
    }

    private static GeminaException malformed(String reason, SubmitResponse response, Throwable cause) {
        return malformed(reason, response.status, response.body, cause);
    }

    private static GeminaException malformed(String reason, int status, String body, Throwable cause) {
        return new GeminaException("Malformed server response: " + reason, status, body, cause);
    }
}
