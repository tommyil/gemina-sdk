package co.gemina.sdk;

import java.io.File;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import co.gemina.sdk.generated.ApiClient;

import okhttp3.Headers;
import okhttp3.MediaType;
import okhttp3.MultipartBody;
import okhttp3.RequestBody;

/**
 * {@link ApiClient} with two fixes on top of the generated code:
 *
 * <ol>
 *   <li>Multipart form fields are sent the way the API reads a form: every
 *   value is its own plain-text part holding its wire string, and a list (e.g.
 *   {@code extraction_types}) is one part per item. The generated writer
 *   JSON-encodes anything that is not a {@code String}, so the API got
 *   {@code "velox"} with the quote marks for {@code model_type} (and the
 *   template id, and the whole list once per item) and answered 422.</li>
 *   <li>HEIC/HEIF/AVIF files get a correct multipart {@code Content-Type}.
 *   The generated base class derives it via
 *   {@code URLConnection.guessContentTypeFromName}, whose JDK table
 *   ({@code content-types.properties}) predates those formats and returns
 *   {@code null} — degraded to {@code application/octet-stream}. The Gemina
 *   FileTag endpoint is content-type-driven, so octet-stream fails with a
 *   415 even though the API supports the format.</li>
 * </ol>
 *
 * <p>Used automatically by every {@link GeminaClient} constructor that builds
 * its own client. The file submit ({@link GeminaClient#processDocument}, or
 * {@code client.documents().createDocumentProcessingRequest}) sends a correct
 * form whatever {@link ApiClient} you inject (see {@code GeminaDocumentApi}).
 * The other {@code client.documents()} file routes ({@code /requests/user},
 * {@code /uploads}, {@code /uploads/user}) send a correct form only through
 * an instance of this class. FileTag and template uploads send just the file;
 * they need this class only for the HEIC/HEIF/AVIF Content-Type.</p>
 */
public class GeminaApiClient extends ApiClient {

    private static final MediaType TEXT_PLAIN = MediaType.get("text/plain");

    @Override
    public RequestBody buildRequestBodyMultipart(Map<String, Object> formParams) {
        return multipartForm(this, formParams);
    }

    /**
     * The multipart body for {@code formParams}, as the API reads a form.
     * {@code client} supplies the value formatting
     * ({@link ApiClient#parameterToString}: an enum's value, a UUID's
     * {@code toString}, {@code true}/{@code false}) and the file Content-Type
     * guess, so a request built for a plain generated client keeps that
     * client's own behaviour for both.
     *
     * @param client     the client the request is built for
     * @param formParams form field name to value: a {@link File}, a scalar,
     *                   or a {@link List} of either (one part per item)
     */
    static MultipartBody multipartForm(ApiClient client, Map<String, Object> formParams) {
        MultipartBody.Builder body = new MultipartBody.Builder().setType(MultipartBody.FORM);
        for (Map.Entry<String, Object> param : formParams.entrySet()) {
            Object value = param.getValue();
            if (value instanceof List) {
                for (Object item : (List<?>) value) {
                    addFormPart(client, body, param.getKey(), item);
                }
            } else {
                addFormPart(client, body, param.getKey(), value);
            }
        }
        return body.build();
    }

    /** One part: a file with its name and Content-Type, or the value's wire string as plain text. */
    private static void addFormPart(ApiClient client, MultipartBody.Builder body, String name, Object value) {
        if (value instanceof File) {
            File file = (File) value;
            Headers headers = Headers.of("Content-Disposition",
                    "form-data; name=\"" + name + "\"; filename=\"" + file.getName() + "\"");
            body.addPart(headers, RequestBody.create(file, MediaType.parse(client.guessContentTypeFromFile(file))));
        } else {
            Headers headers = Headers.of("Content-Disposition", "form-data; name=\"" + name + "\"");
            body.addPart(headers, RequestBody.create(client.parameterToString(value), TEXT_PLAIN));
        }
    }

    /**
     * Content-Type guessing that also recognizes the modern still-image
     * formats the Gemina API accepts. The JDK's
     * {@code content-types.properties} lacks HEIC/HEIF/AVIF entries, so the
     * generated implementation falls back to
     * {@code application/octet-stream} for them — which the content-type-
     * driven FileTag endpoint rejects with a 415.
     */
    @Override
    public String guessContentTypeFromFile(File file) {
        String contentType = super.guessContentTypeFromFile(file);
        if (contentType != null && !"application/octet-stream".equals(contentType)) {
            return contentType;
        }
        String name = file.getName().toLowerCase(Locale.ROOT);
        if (name.endsWith(".heic") || name.endsWith(".hif")) {
            return "image/heic";
        }
        if (name.endsWith(".heif")) {
            return "image/heif";
        }
        if (name.endsWith(".avif")) {
            return "image/avif";
        }
        // Literal rather than contentType: super currently coerces null to
        // octet-stream, but a future regeneration must not be able to make
        // this method return null (MediaType.parse(null) would NPE).
        return "application/octet-stream";
    }
}
