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
import co.gemina.sdk.generated.model.DocumentProcessingResultOutDTO;
import co.gemina.sdk.generated.model.ResponseStatus;

import okhttp3.Call;
import okhttp3.Response;
import okhttp3.ResponseBody;

/**
 * {@link GeminaClient#submitDocument}'s rule for a submit response (contract
 * §2), read from the body as received, before the result model reads it.
 * {@link GeminaClient#processDocument}'s submit reads a non-2xx response with
 * the same failed-envelope rule.
 */
final class SubmitResponses {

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
     * API's failed envelope raises {@link GeminaProcessingException}; any other
     * status outside 200–299 raises {@link ApiException}, as the generated
     * client builds it; a 2xx body that is not a JSON object, says
     * {@code failed}, or can't be read as a result raises the
     * malformed-response {@link GeminaException}. Then the submit rule: the
     * three successful terminal statuses return, and every other status needs
     * {@code meta.correlationId}.
     */
    static DocumentProcessingResultOutDTO accept(SubmitResponse response) throws ApiException {
        GeminaException failure = failedEnvelopeError(response);
        if (failure != null) {
            throw failure;
        }
        if (response.status < 200 || response.status > 299) {
            throw new ApiException(response.message, response.status, response.headers, response.body);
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
            result = JSON.getGson().fromJson(body, DocumentProcessingResultOutDTO.class);
        } catch (JsonParseException | IllegalArgumentException | DateTimeException modelRejected) {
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
     * The error for the API's failed envelope ({@code api_exception_handlers.py}):
     * a JSON object with {@code status: "failed"} and an {@code errors} list of
     * JSON objects, sent with any HTTP status and with {@code meta} null or
     * not. Its result is read from a copy in which a missing {@code data} is
     * null and a missing or null {@code meta} is {@code {}}; the error keeps
     * the body as received. A copy the result model still rejects gives the
     * malformed-response {@link GeminaException} instead. {@code null} for any
     * other body.
     */
    private static GeminaException failedEnvelopeError(SubmitResponse response) {
        return failedEnvelopeError(response.status, response.body, null);
    }

    /**
     * {@link #failedEnvelopeError(SubmitResponse)} for a response the generated
     * client already raised: {@link GeminaClient#processDocument}'s submit,
     * whose {@link ApiException} becomes the processing error's {@code cause}.
     *
     * @param status the response's HTTP status
     * @param body   the response's body, exactly as received, or {@code null}
     * @param cause  the generated client's error for the response, or {@code null}
     */
    static GeminaException failedEnvelopeError(int status, String body, Throwable cause) {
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
            result = JSON.getGson().fromJson(readable, DocumentProcessingResultOutDTO.class);
        } catch (JsonParseException | IllegalArgumentException | DateTimeException modelRejected) {
            return malformed("the result model can't read the failed submit response", status, body, modelRejected);
        }
        return new GeminaProcessingException(result, status, body, cause);
    }

    private static boolean isFailed(JsonObject body) {
        JsonElement status = body.get("status");
        return status != null && status.isJsonPrimitive() && status.getAsJsonPrimitive().isString()
                && "failed".equals(status.getAsString());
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

    private static GeminaException malformed(String reason, SubmitResponse response, Throwable cause) {
        return malformed(reason, response.status, response.body, cause);
    }

    private static GeminaException malformed(String reason, int status, String body, Throwable cause) {
        return new GeminaException("Malformed server response: " + reason, status, body, cause);
    }
}
