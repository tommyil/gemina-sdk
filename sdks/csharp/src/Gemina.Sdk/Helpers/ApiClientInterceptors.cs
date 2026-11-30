using System;
using System.Linq;
using RestSharp;

namespace Gemina.Sdk.Client
{
    /// <summary>
    /// Hand-written half of the generated <see cref="ApiClient"/>: implements
    /// its <c>InterceptRequest</c> hook, which the generated client calls on
    /// the path that sync and async calls share, just before sending. Lives
    /// outside <c>Generated/</c> so regeneration never touches it.
    /// </summary>
    public partial class ApiClient
    {
        private const string ContentTypeHeader = "Content-Type";
        private const string MultipartFormData = "multipart/form-data";

        partial void InterceptRequest(RestRequest request)
        {
            SendEmptyMultipartWithoutBody(request);
        }

        /// <summary>
        /// A multipart operation called with no parts (resume with no file)
        /// would go out as RestSharp's zero-part body,
        /// <c>--b\r\n\r\n--b--\r\n</c>, which the API answers with a 400.
        /// Such a request is sent with no body and no multipart Content-Type
        /// instead. Headers, query and URL parameters don't count as parts.
        /// The multipart header has to go too: RestSharp would otherwise give
        /// it an empty body with a boundary-less multipart type, also a 400.
        /// </summary>
        private static void SendEmptyMultipartWithoutBody(RestRequest request)
        {
            if (!request.AlwaysMultipartFormData || request.Files.Count > 0)
            {
                return;
            }

            if (request.Parameters.Any(p => p.Type == ParameterType.GetOrPost || p.Type == ParameterType.RequestBody))
            {
                return;
            }

            request.AlwaysMultipartFormData = false;
            var multipartHeaders = request.Parameters
                .Where(p => p.Type == ParameterType.HttpHeader
                            && string.Equals(p.Name, ContentTypeHeader, StringComparison.OrdinalIgnoreCase)
                            && p.Value is string value
                            && value.StartsWith(MultipartFormData, StringComparison.OrdinalIgnoreCase))
                .ToList();
            foreach (var header in multipartHeaders)
            {
                request.RemoveParameter(header);
            }
        }
    }
}
