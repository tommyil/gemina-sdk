package co.gemina.sdk;

import java.io.File;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import co.gemina.sdk.generated.ApiCallback;
import co.gemina.sdk.generated.ApiClient;
import co.gemina.sdk.generated.ApiException;
import co.gemina.sdk.generated.ProgressRequestBody;
import co.gemina.sdk.generated.api.DocumentApi;
import co.gemina.sdk.generated.model.ModelType;
import co.gemina.sdk.generated.model.UploadExtractionTypeEnum;

import okhttp3.MultipartBody;
import okhttp3.Request;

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

    GeminaDocumentApi(ApiClient apiClient) {
        super(apiClient);
    }

    /**
     * The generated call, with its body replaced by
     * {@link GeminaApiClient#multipartForm}. Everything else comes from the
     * generated builder on the client this group holds now: the base URL (or
     * {@link #setCustomBaseUrl}), the API key, default headers and cookies,
     * and the callback tag. The call runs on that client's OkHttp client, so
     * its interceptors apply.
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
        Request generated = super.createDocumentProcessingRequestCall(externalId, extractionTypes, _file,
                correction, endUserId, evaluation, includeCoordinates, modelType, templateId, thinking,
                _callback).request();

        // Field names as the generated builder puts them; unset options are not sent.
        Map<String, Object> form = new LinkedHashMap<String, Object>();
        putIfSet(form, "external_id", externalId);
        putIfSet(form, "extraction_types", extractionTypes);
        putIfSet(form, "file", _file);
        putIfSet(form, "correction", correction);
        putIfSet(form, "end_user_id", endUserId);
        putIfSet(form, "evaluation", evaluation);
        putIfSet(form, "include_coordinates", includeCoordinates);
        putIfSet(form, "model_type", modelType);
        putIfSet(form, "template_id", templateId);
        putIfSet(form, "thinking", thinking);

        ApiClient apiClient = getApiClient();
        MultipartBody body = GeminaApiClient.multipartForm(apiClient, form);
        Request request = generated.newBuilder()
                // The generated header has no boundary; interceptors see the real one.
                .header("Content-Type", body.contentType().toString())
                .method(generated.method(), _callback == null ? body : new ProgressRequestBody(body, _callback))
                .build();
        return apiClient.getHttpClient().newCall(request);
    }

    private static void putIfSet(Map<String, Object> form, String name, Object value) {
        if (value != null) {
            form.put(name, value);
        }
    }
}
