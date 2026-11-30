package co.gemina.sdk;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

import co.gemina.sdk.generated.ApiClient;

import okhttp3.MediaType;
import okhttp3.MultipartBody;
import okhttp3.RequestBody;

/**
 * {@link ApiClient} with these fixes on top of the generated code:
 *
 * <ol>
 *   <li>Multipart form fields are sent the way the API reads a form: every
 *   value is its own plain-text part holding its wire string, and a list (e.g.
 *   {@code extraction_types}) is one part per item. The generated writer
 *   JSON-encodes anything that is not a {@code String}, so the API got
 *   {@code "velox"} with the quote marks for {@code model_type} (and the
 *   template id, and the whole list once per item) and answered 422.</li>
 *   <li>A file part keeps a non-ASCII filename (a Hebrew one, say). The
 *   generated writer builds the part header with {@code Headers.of}, which
 *   accepts only ASCII, so the upload threw {@link IllegalArgumentException}
 *   before connecting. The name now goes out as raw UTF-8, which the API
 *   reads.</li>
 *   <li>A file part's {@code Content-Type} comes from the name's final
 *   extension, looked up first in the API's own format list (see
 *   {@link #guessContentTypeFromFile}). The JDK's table lacks HEIC/HEIF/AVIF
 *   (octet-stream, which the content-type-driven FileTag endpoint rejects with
 *   a 415) and reads a {@code #} as a URL fragment ({@code a.png #2.pdf} came
 *   out as {@code image/png}).</li>
 *   <li>A multipart call with no form values (resume with no file) sends an
 *   empty form, the closing delimiter alone. OkHttp refuses to build a form
 *   with no parts, so the call threw {@link IllegalStateException} before
 *   sending.</li>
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
 * they need this class for the filename and the Content-Type. Fixes 2 to 4
 * apply only through this class: an injected plain {@link ApiClient} keeps
 * the generated file part and empty-form failure on every route.</p>
 */
public class GeminaApiClient extends ApiClient {

    /**
     * The part type for each file extension the API accepts. Mirrors the
     * backend's supported formats (gemina-api-v2
     * {@code src/app/common/media/formats.py}); keep the two in step.
     */
    private static final Map<String, String> API_FORMAT_TYPES;

    static {
        Map<String, String> types = new HashMap<String, String>();
        types.put("pdf", "application/pdf");
        types.put("png", "image/png");
        types.put("jpg", "image/jpeg");
        types.put("jpeg", "image/jpeg");
        types.put("gif", "image/gif");
        types.put("webp", "image/webp");
        types.put("heic", "image/heic");
        types.put("hif", "image/heic");
        types.put("heif", "image/heif");
        types.put("avif", "image/avif");
        API_FORMAT_TYPES = Collections.unmodifiableMap(types);
    }

    /**
     * One part per value, and one per item of a list. Files go through the
     * {@code addPartToMultiPartBuilder(..., File)} hook, so a subclass that
     * customizes the file part keeps doing so. Every other value is sent as
     * its {@link #parameterToString} wire string (an enum's value, a UUID's
     * {@code toString}, {@code true}/{@code false}), which the inherited hook
     * writes as a plain-text part.
     *
     * <p>With no form values at all (the generated call leaves an unset
     * optional file out of the map), the body is an empty form: the closing
     * delimiter alone, which the API reads as a form with no fields. A form
     * whose values the hooks turned into no parts still fails in OkHttp's
     * {@code build()}, so a file hook that writes nothing can't send a
     * request without its document.</p>
     */
    @Override
    public RequestBody buildRequestBodyMultipart(Map<String, Object> formParams) {
        if (formParams.isEmpty()) {
            return emptyForm();
        }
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
     * An empty {@code multipart/form-data} body: the closing delimiter alone,
     * with the boundary in the body's own type, which OkHttp sends in place of
     * the generated call's boundary-less header. The {@code byte[]} overload
     * keeps that type exact; the {@code String} one appends a charset.
     */
    private static RequestBody emptyForm() {
        String boundary = UUID.randomUUID().toString();
        return RequestBody.create(("--" + boundary + "--\r\n").getBytes(StandardCharsets.US_ASCII),
                MediaType.get("multipart/form-data; boundary=" + boundary));
    }

    /**
     * The file part, named with the file's own name. OkHttp's
     * {@code addFormDataPart} writes a non-ASCII name as raw UTF-8 (and a
     * {@code "} as {@code %22}); the generated version builds the header with
     * {@code Headers.of}, which throws on anything outside ASCII. The type is
     * {@link #guessContentTypeFromFile}'s, called with the original file, so
     * a subclass that overrides it still decides the type.
     */
    @Override
    protected void addPartToMultiPartBuilder(MultipartBody.Builder mpBuilder, String key, File file) {
        mpBuilder.addFormDataPart(key, file.getName(),
                RequestBody.create(file, MediaType.parse(guessContentTypeFromFile(file))));
    }

    /**
     * The part type for a file, from its name's final extension (after the
     * last {@code .}, any case). An extension the API accepts gets the API's
     * type from its own format list. Only other extensions fall back to the
     * generated lookup, the JDK's {@code FileNameMap}, which lacks
     * HEIC/HEIF/AVIF and reads a {@code #} in the name as a URL fragment (so
     * {@code a.png #2.pdf} would be {@code image/png}). Anything still unknown
     * is {@code application/octet-stream}. Override it to choose the type
     * yourself.
     */
    @Override
    public String guessContentTypeFromFile(File file) {
        String name = file.getName();
        int dot = name.lastIndexOf('.');
        if (dot >= 0) {
            String apiType = API_FORMAT_TYPES.get(name.substring(dot + 1).toLowerCase(Locale.ROOT));
            if (apiType != null) {
                return apiType;
            }
        }
        String contentType = super.guessContentTypeFromFile(file);
        // Checked rather than trusted: super currently coerces null to
        // octet-stream, but a future regeneration must not be able to make
        // this method return null (MediaType.parse(null) would NPE).
        return contentType != null ? contentType : "application/octet-stream";
    }
}
