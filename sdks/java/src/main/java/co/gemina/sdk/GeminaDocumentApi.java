package co.gemina.sdk;

import java.io.File;
import java.util.Collections;
import java.util.List;
import java.util.UUID;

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
 * {@link GeminaClient#processDocument} uses, with a {@link GeminaApiClient}
 * or a plain generated {@link ApiClient} (the exceptions are listed on
 * {@link #createDocumentProcessingRequestCall}).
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
     * and cookies, tags) and the file part its own writer and file hook write
     * for the file alone, byte for byte, and runs on the client's OkHttp
     * client, so its interceptors and client-level timeouts apply. It does not
     * keep what a {@code buildCall} override did to the call it returned (a
     * per-call timeout, say); for that, extend {@link GeminaApiClient}.</p>
     *
     * <p>Two cases are not corrected. A client whose
     * {@code buildRequestBodyMultipart} returns something other than a
     * {@link MultipartBody} (its own writer, or a decorated body) owns the
     * form encoding, so its call is sent as built. A client whose file hook
     * writes no part fails with {@link GeminaException} before anything is
     * sent.</p>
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

        if (_file == null) {
            // As the generated entry points check it; the file form below needs it.
            throw new ApiException("Missing the required parameter '_file' when calling "
                    + "createDocumentProcessingRequest(Async)");
        }
        okhttp3.Call generated = super.createDocumentProcessingRequestCall(externalId, extractionTypes, _file,
                correction, endUserId, evaluation, includeCoordinates, modelType, templateId, thinking,
                _callback);

        // The client's own file part: a form of the file alone, written by its
        // writer and file hook, so every part in it belongs to the file.
        RequestBody fileForm;
        try {
            fileForm = apiClient.buildRequestBodyMultipart(
                    Collections.<String, Object>singletonMap(FILE_FIELD, _file));
        } catch (IllegalStateException noParts) {
            // OkHttp's MultipartBody.Builder.build() refuses a form with no
            // parts: the client's file hook wrote none.
            throw new GeminaException("The injected ApiClient wrote no multipart part for the file, so the "
                    + "upload would have no document. Pass a GeminaApiClient, or make its "
                    + "addPartToMultiPartBuilder(..., File) add the file part.", noParts);
        }
        if (!(fileForm instanceof MultipartBody)) {
            // The client replaced the multipart writer and owns the form
            // encoding; there are no parts to correct, so send its call as built.
            return generated;
        }

        MultipartBody.Builder form = new MultipartBody.Builder().setType(MultipartBody.FORM);
        for (MultipartBody.Part part : ((MultipartBody) fileForm).parts()) {
            form.addPart(part);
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

        // newBuilder keeps everything the client put on its request, tags included.
        Request built = generated.request();
        Request request = built.newBuilder()
                // The generated header has no boundary; interceptors see the real one.
                .header("Content-Type", body.contentType().toString())
                .method(built.method(), _callback == null ? body : new ProgressRequestBody(body, _callback))
                .build();
        return apiClient.getHttpClient().newCall(request);
    }

    /**
     * Each of the value's {@link GeminaApiClient#partValues} as a plain-text
     * part holding its {@link ApiClient#parameterToString} wire string, the
     * way {@link GeminaApiClient} sends it. Only an unset option (a
     * {@code null} value) is left out; a {@code null} list item is sent as an
     * empty part, as the default client sends it.
     */
    private static void addTextParts(MultipartBody.Builder form, ApiClient apiClient, String name, Object value) {
        if (value == null) {
            return;
        }
        for (Object item : GeminaApiClient.partValues(value)) {
            form.addPart(Headers.of("Content-Disposition", "form-data; name=\"" + name + "\""),
                    RequestBody.create(apiClient.parameterToString(item), TEXT_PLAIN));
        }
    }
}
