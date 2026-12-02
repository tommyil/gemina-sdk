using System.Runtime.ExceptionServices;
using RestSharp;

namespace Gemina.Sdk.Client
{
    /// <summary>
    /// Hand-written checks the generated client calls through its template
    /// overrides (<c>config/templates/csharp</c>), so that a typed call never
    /// returns <c>null</c> in place of its result. Lives outside
    /// <c>Generated/</c> so regeneration never touches it.
    /// </summary>
    internal static class GeneratedResponses
    {
        /// <summary>
        /// Rethrows the failure of a request that got no response (DNS, TLS,
        /// connect, timeout, cancellation), which RestSharp keeps in
        /// <see cref="RestResponseBase.ErrorException"/> with status 0, with
        /// its original stack. Cancellation stays an
        /// <see cref="System.OperationCanceledException"/>. A status-0 response
        /// without an exception throws <see cref="ApiException"/> with code 0.
        /// Used by the generated <c>ApiClient</c> (<c>ApiClient.mustache</c>)
        /// and by the helpers' own transports.
        /// </summary>
        internal static void ThrowIfNoResponse(RestResponse response)
        {
            if (response.StatusCode != 0)
            {
                return;
            }

            if (response.ErrorException != null)
            {
                ExceptionDispatchInfo.Capture(response.ErrorException).Throw();
            }

            throw new ApiException(0, "No response was received: " + response.ErrorMessage);
        }

        /// <summary>
        /// The result of a typed generated call (<c>api.mustache</c>): the
        /// response's data, or, when it has none, an <see cref="ApiException"/>
        /// with the response's status, raw body and headers. RestSharp leaves
        /// the data null when it can't read the body as the result model (HTML
        /// from a proxy, an empty 200, a body the model rejects, a union none of
        /// whose schemas fits); its reason (<c>ErrorText</c>) goes in the
        /// message. A 3xx is never a result: it throws the
        /// <see cref="ApiException"/> the exception factory would build, which
        /// acts only from 400 up (HttpClient follows a 3xx with a Location, so
        /// one without gets here). A 4xx or 5xx never gets here: the exception
        /// factory throws first. <c>WithHttpInfo</c> calls don't use this, so
        /// they still return the response as read.
        /// </summary>
        internal static T RequireData<T>(ApiResponse<T> response, string operationName)
        {
            var status = (int)response.StatusCode;
            if (status >= 300 && status <= 399)
            {
                throw new ApiException(
                    status, $"Error calling {operationName}: {response.RawContent}", response.RawContent, response.Headers);
            }

            if (response.Data != null)
            {
                return response.Data;
            }

            var reason = string.IsNullOrEmpty(response.ErrorText)
                ? $"the HTTP {(int)response.StatusCode} response has no {typeof(T).Name} in its body"
                : $"the HTTP {(int)response.StatusCode} response body could not be read as {typeof(T).Name}: {response.ErrorText}";
            throw new ApiException(
                (int)response.StatusCode,
                $"Error calling {operationName}: {reason}",
                response.RawContent,
                response.Headers);
        }
    }
}
