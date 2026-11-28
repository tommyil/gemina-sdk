package co.gemina.sdk;

import java.io.File;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import co.gemina.sdk.generated.ApiClient;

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
 * {@code client.documents().createDocumentProcessingRequest}) also sends a
 * correct form through an injected plain generated {@link ApiClient} (see
 * {@code GeminaDocumentApi}). A client whose own
 * {@code buildRequestBodyMultipart} returns something other than a
 * {@code MultipartBody} owns its encoding and is sent as it builds it; extend
 * this class instead.
 * The other {@code client.documents()} file routes ({@code /requests/user},
 * {@code /uploads}, {@code /uploads/user}) send a correct form only through
 * an instance of this class. FileTag and template uploads send just the file;
 * they need this class only for the HEIC/HEIF/AVIF Content-Type.</p>
 */
public class GeminaApiClient extends ApiClient {

    /**
     * One part per value, and one per item of a list. Files go through the
     * inherited {@code addPartToMultiPartBuilder(..., File)} hook, so a
     * subclass that customizes the file part keeps doing so. Every other
     * value is sent as its {@link #parameterToString} wire string (an enum's
     * value, a UUID's {@code toString}, {@code true}/{@code false}), which the
     * inherited hook writes as a plain-text part.
     */
    @Override
    public RequestBody buildRequestBodyMultipart(Map<String, Object> formParams) {
        MultipartBody.Builder mpBuilder = new MultipartBody.Builder().setType(MultipartBody.FORM);
        for (Map.Entry<String, Object> param : formParams.entrySet()) {
            for (Object item : partValues(param.getValue())) {
                addFormPart(mpBuilder, param.getKey(), item);
            }
        }
        return mpBuilder.build();
    }

    /**
     * The values one form field is sent as, one part each: every item of a
     * list, in order, or the value itself. Nothing is skipped: a {@code null}
     * item becomes an empty part ({@link #parameterToString} of {@code null}),
     * which the API rejects, instead of a shorter list it would accept. Shared
     * with {@code GeminaDocumentApi}'s writer for plain clients.
     */
    static List<?> partValues(Object value) {
        return value instanceof List ? (List<?>) value : Collections.singletonList(value);
    }

    private void addFormPart(MultipartBody.Builder mpBuilder, String key, Object value) {
        if (value instanceof File) {
            addPartToMultiPartBuilder(mpBuilder, key, (File) value);
        } else {
            addPartToMultiPartBuilder(mpBuilder, key, (Object) parameterToString(value));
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
