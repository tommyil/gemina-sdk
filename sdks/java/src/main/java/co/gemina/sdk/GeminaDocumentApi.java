package co.gemina.sdk;

import java.io.File;
import java.util.List;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import co.gemina.sdk.generated.ApiCallback;
import co.gemina.sdk.generated.ApiClient;
import co.gemina.sdk.generated.ApiException;
import co.gemina.sdk.generated.ProgressRequestBody;
import co.gemina.sdk.generated.api.DocumentApi;
import co.gemina.sdk.generated.model.ModelType;
import co.gemina.sdk.generated.model.UploadExtractionTypeEnum;

import okhttp3.Headers;
import okhttp3.MediaType;
import okhttp3.MultipartBody;
import okhttp3.Request;
import okhttp3.RequestBody;

/**
 * The document group {@link GeminaClient#documents()} hands out. It sends a
 * correct form on {@code POST /api/v1/documents/requests}, the file submit
 * {@link GeminaClient#processDocument} uses, whatever {@link ApiClient} it
 * holds.
 *
 * <p>The generated request writer is a method of the {@link ApiClient}, so a
 * plain generated client (passed to {@link GeminaClient#GeminaClient(ApiClient)}
 * or {@link #setApiClient}) JSON-encodes every form value that is not a
 * {@code String} and sends the whole {@code extraction_types} list once per
 * item; the API answers 422. Overriding the public call builder fixes the
 * synchronous, {@code WithHttpInfo} and async variants of this route at once,
 * because the generated ones all build their call through it.</p>
 */
final class GeminaDocumentApi extends DocumentApi {

    private static final MediaType TEXT_PLAIN = MediaType.get("text/plain");
    private static final Pattern FORM_NAME = Pattern.compile("(?:^|;)\\s*name=\"([^\"]*)\"");
    private static final String FILE_FIELD = "file";

    GeminaDocumentApi(ApiClient apiClient) {
        super(apiClient);
    }

    /**
     * The generated call, built by the client this group holds now.
     *
     * <p>A {@link GeminaApiClient} (or a subclass) already writes a correct
     * form, so its call is returned exactly as the client finalized it,
     * including anything its {@code buildCall} applied.</p>
     *
     * <p>For any other client the body is corrected, which means a new call:
     * an OkHttp request's body can only be replaced by building a new request,
     * and a plain client gives no earlier hook, because it writes the body
     * inside {@code buildRequest}. The new call keeps the request the client
     * built (base URL or {@link #setCustomBaseUrl}, API key, default headers
     * and cookies, callback tag) and the file part its own file hook wrote, and
     * runs on the client's OkHttp client, so its interceptors and client-level
     * timeouts apply. It does not keep what a {@code buildCall} override did to
     * the call it returned (a per-call timeout, say); for that, extend
     * {@link GeminaApiClient}.</p>
     *
     * <p>The generated builder also hands the body it wrote to the
     * authentication step. This route authenticates with the {@code X-API-Key}
     * header alone, which never reads the body, so replacing it afterwards
     * changes nothing the API checks.</p>
     */
    @Override
    public okhttp3.Call createDocumentProcessingRequestCall(String externalId,
            List<UploadExtractionTypeEnum> extractionTypes, File _file, Boolean correction, String endUserId,
            Boolean evaluation, Boolean includeCoordinates, ModelType modelType, UUID templateId,
            Boolean thinking, final ApiCallback _callback) throws ApiException {
        ApiClient apiClient = getApiClient();
        if (apiClient instanceof GeminaApiClient) {
            return super.createDocumentProcessingRequestCall(externalId, extractionTypes, _file,
                    correction, endUserId, evaluation, includeCoordinates, modelType, templateId, thinking,
                    _callback);
        }

        // Built without the callback so the body is the client's own multipart
        // body, not a progress wrapper; the callback is attached below, the way
        // the generated builder attaches it.
        Request generated = super.createDocumentProcessingRequestCall(externalId, extractionTypes, _file,
                correction, endUserId, evaluation, includeCoordinates, modelType, templateId, thinking,
                null).request();
        if (!(generated.body() instanceof MultipartBody)) {
            throw new GeminaException("The injected ApiClient's buildRequestBodyMultipart returned "
                    + generated.body() + ", not a MultipartBody; pass a GeminaApiClient instead");
        }

        MultipartBody.Builder form = new MultipartBody.Builder().setType(MultipartBody.FORM);
        for (MultipartBody.Part part : ((MultipartBody) generated.body()).parts()) {
            if (FILE_FIELD.equals(formName(part))) {
                form.addPart(part); // as the client's file hook wrote it
            }
        }
        // Field names as the generated builder puts them; unset options are not sent.
        addTextParts(form, apiClient, "external_id", externalId);
        addTextParts(form, apiClient, "extraction_types", extractionTypes);
        addTextParts(form, apiClient, "correction", correction);
        addTextParts(form, apiClient, "end_user_id", endUserId);
        addTextParts(form, apiClient, "evaluation", evaluation);
        addTextParts(form, apiClient, "include_coordinates", includeCoordinates);
        addTextParts(form, apiClient, "model_type", modelType);
        addTextParts(form, apiClient, "template_id", templateId);
        addTextParts(form, apiClient, "thinking", thinking);
        MultipartBody body = form.build();

        Request request = generated.newBuilder()
                .tag(_callback)
                // The generated header has no boundary; interceptors see the real one.
                .header("Content-Type", body.contentType().toString())
                .method(generated.method(), _callback == null ? body : new ProgressRequestBody(body, _callback))
                .build();
        return apiClient.getHttpClient().newCall(request);
    }

    /**
     * The value's wire string ({@link ApiClient#parameterToString}) as a
     * plain-text part, the way the generated writer sends a {@code String};
     * one part per item of a list, none for an unset value.
     */
    private static void addTextParts(MultipartBody.Builder form, ApiClient apiClient, String name, Object value) {
        if (value == null) {
            return;
        }
        if (value instanceof List) {
            for (Object item : (List<?>) value) {
                addTextParts(form, apiClient, name, item);
            }
            return;
        }
        form.addPart(Headers.of("Content-Disposition", "form-data; name=\"" + name + "\""),
                RequestBody.create(apiClient.parameterToString(value), TEXT_PLAIN));
    }

    /** The form name in the part's {@code Content-Disposition}, or null. */
    private static String formName(MultipartBody.Part part) {
        String disposition = part.headers() == null ? null : part.headers().get("Content-Disposition");
        if (disposition == null) {
            return null;
        }
        Matcher matcher = FORM_NAME.matcher(disposition);
        return matcher.find() ? matcher.group(1) : null;
    }
}
