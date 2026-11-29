using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Gemina.Sdk.Api;
using Gemina.Sdk.Client;
using Gemina.Sdk.Model;

namespace Gemina.Sdk
{
    /// <summary>
    /// Drop-in <see cref="IFileTagApi"/> decorator for the upload calls. All
    /// eight upload members (sync/async × plain/WithHttpInfo ×
    /// TagDocument/TagDocumentByUser) route through
    /// <see cref="FileTagTransport"/>. Before 0.18.0 that was the only way to
    /// send a typed part: the generated multipart path passed no content type
    /// to RestSharp, so every FileTag upload went out as
    /// <c>application/octet-stream</c>, which the content-type-driven FileTag
    /// endpoint rejects. The generated writer now resolves the part's type and
    /// name the same way (<c>config/templates/csharp</c>), so a raw
    /// <c>new FileTagApi(...)</c> uploads correctly too. What the decorator
    /// still adds: a transport failure (no response) is rethrown instead of
    /// returned as a status-0 response, and an empty or unreadable 2xx body
    /// throws <see cref="GeminaException"/> where the generated client would
    /// return null. The caller's <see cref="ExceptionFactory"/> is applied to
    /// the transport's response exactly like generated call sites do, so
    /// HTTP error behaviour is unchanged. Everything else delegates to an
    /// inner generated <see cref="FileTagApi"/> untouched.
    ///
    /// <see cref="GeminaClient.FileTag"/> returns this decorator by default.
    /// </summary>
    internal sealed class FileTagApiWithTypedUploads : IFileTagApi
    {
        private readonly FileTagApi _inner;
        private IFileTagTransport _transport;

        internal FileTagApiWithTypedUploads(Configuration configuration)
        {
            _inner = UnknownEnumValues.Tolerate(new FileTagApi(configuration));
            _transport = new FileTagTransport(_inner.Configuration);
        }

        /// <summary>The upload transport; injectable in tests.</summary>
        internal IFileTagTransport Transport
        {
            get => _transport;
            set => _transport = value;
        }

        // ---- IApiAccessor ----

        /// <inheritdoc />
        public IReadableConfiguration Configuration
        {
            get => _inner.Configuration;
            set
            {
                _inner.Configuration = value;
                // Rebuild from the inner api's own property rather than `value`:
                // if regeneration ever makes that setter merge/normalize its
                // input (like the generated ctor does), the transport stays on
                // the configuration the generated members actually use.
                _transport = new FileTagTransport(_inner.Configuration);
            }
        }

        /// <inheritdoc />
        public ExceptionFactory ExceptionFactory
        {
            get => _inner.ExceptionFactory;
            set => _inner.ExceptionFactory = value;
        }

        /// <inheritdoc />
        public string GetBasePath()
        {
            return _inner.GetBasePath();
        }

        // ---- Non-upload members: generated behaviour unchanged ----

        /// <inheritdoc />
        public FileTagBalanceOutDTO GetMyFiletagBalance(int operationIndex = 0)
        {
            return _inner.GetMyFiletagBalance(operationIndex);
        }

        /// <inheritdoc />
        public ApiResponse<FileTagBalanceOutDTO> GetMyFiletagBalanceWithHttpInfo(int operationIndex = 0)
        {
            return _inner.GetMyFiletagBalanceWithHttpInfo(operationIndex);
        }

        /// <inheritdoc />
        public Task<FileTagBalanceOutDTO> GetMyFiletagBalanceAsync(int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            return _inner.GetMyFiletagBalanceAsync(operationIndex, cancellationToken);
        }

        /// <inheritdoc />
        public Task<ApiResponse<FileTagBalanceOutDTO>> GetMyFiletagBalanceWithHttpInfoAsync(int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            return _inner.GetMyFiletagBalanceWithHttpInfoAsync(operationIndex, cancellationToken);
        }

        /// <inheritdoc />
        public CreditTransactionListOutDTO GetMyFiletagCreditHistory(int? skip = default, int? limit = default, int operationIndex = 0)
        {
            return _inner.GetMyFiletagCreditHistory(skip, limit, operationIndex);
        }

        /// <inheritdoc />
        public ApiResponse<CreditTransactionListOutDTO> GetMyFiletagCreditHistoryWithHttpInfo(int? skip = default, int? limit = default, int operationIndex = 0)
        {
            return _inner.GetMyFiletagCreditHistoryWithHttpInfo(skip, limit, operationIndex);
        }

        /// <inheritdoc />
        public Task<CreditTransactionListOutDTO> GetMyFiletagCreditHistoryAsync(int? skip = default, int? limit = default, int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            return _inner.GetMyFiletagCreditHistoryAsync(skip, limit, operationIndex, cancellationToken);
        }

        /// <inheritdoc />
        public Task<ApiResponse<CreditTransactionListOutDTO>> GetMyFiletagCreditHistoryWithHttpInfoAsync(int? skip = default, int? limit = default, int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            return _inner.GetMyFiletagCreditHistoryWithHttpInfoAsync(skip, limit, operationIndex, cancellationToken);
        }

        /// <inheritdoc />
        public FileTagResultOutDTO SavedFiletagResult(Guid documentId, int operationIndex = 0)
        {
            return _inner.SavedFiletagResult(documentId, operationIndex);
        }

        /// <inheritdoc />
        public ApiResponse<FileTagResultOutDTO> SavedFiletagResultWithHttpInfo(Guid documentId, int operationIndex = 0)
        {
            return _inner.SavedFiletagResultWithHttpInfo(documentId, operationIndex);
        }

        /// <inheritdoc />
        public Task<FileTagResultOutDTO> SavedFiletagResultAsync(Guid documentId, int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            return _inner.SavedFiletagResultAsync(documentId, operationIndex, cancellationToken);
        }

        /// <inheritdoc />
        public Task<ApiResponse<FileTagResultOutDTO>> SavedFiletagResultWithHttpInfoAsync(Guid documentId, int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            return _inner.SavedFiletagResultWithHttpInfoAsync(documentId, operationIndex, cancellationToken);
        }

        /// <inheritdoc />
        public FileTagResultOutDTO SavedFiletagResultUser(Guid documentId, int operationIndex = 0)
        {
            return _inner.SavedFiletagResultUser(documentId, operationIndex);
        }

        /// <inheritdoc />
        public ApiResponse<FileTagResultOutDTO> SavedFiletagResultUserWithHttpInfo(Guid documentId, int operationIndex = 0)
        {
            return _inner.SavedFiletagResultUserWithHttpInfo(documentId, operationIndex);
        }

        /// <inheritdoc />
        public Task<FileTagResultOutDTO> SavedFiletagResultUserAsync(Guid documentId, int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            return _inner.SavedFiletagResultUserAsync(documentId, operationIndex, cancellationToken);
        }

        /// <inheritdoc />
        public Task<ApiResponse<FileTagResultOutDTO>> SavedFiletagResultUserWithHttpInfoAsync(Guid documentId, int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            return _inner.SavedFiletagResultUserWithHttpInfoAsync(documentId, operationIndex, cancellationToken);
        }

        // ---- Upload members: fixed multipart via FileTagTransport ----
        // operationIndex is accepted for interface parity; like the generated
        // code (which only feeds it to GetOperationServerUrl, and this API
        // defines no operation servers) it does not alter the request.

        /// <inheritdoc />
        public FileTagResultOutDTO TagDocument(Stream file, string externalId = default, int operationIndex = 0)
        {
            return TagDocumentWithHttpInfo(file, externalId, operationIndex).Data;
        }

        /// <inheritdoc />
        public ApiResponse<FileTagResultOutDTO> TagDocumentWithHttpInfo(Stream file, string externalId = default, int operationIndex = 0)
        {
            var response = _transport
                .TagDocumentWithHttpInfoAsync(file, externalId, CancellationToken.None)
                .GetAwaiter().GetResult();
            return Checked("TagDocument", response);
        }

        /// <inheritdoc />
        public async Task<FileTagResultOutDTO> TagDocumentAsync(Stream file, string externalId = default, int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            var response = await TagDocumentWithHttpInfoAsync(file, externalId, operationIndex, cancellationToken).ConfigureAwait(false);
            return response.Data;
        }

        /// <inheritdoc />
        public async Task<ApiResponse<FileTagResultOutDTO>> TagDocumentWithHttpInfoAsync(Stream file, string externalId = default, int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            var response = await _transport
                .TagDocumentWithHttpInfoAsync(file, externalId, cancellationToken)
                .ConfigureAwait(false);
            return Checked("TagDocument", response);
        }

        /// <inheritdoc />
        public FileTagResultOutDTO TagDocumentByUser(Stream file, string externalId = default, int operationIndex = 0)
        {
            return TagDocumentByUserWithHttpInfo(file, externalId, operationIndex).Data;
        }

        /// <inheritdoc />
        public ApiResponse<FileTagResultOutDTO> TagDocumentByUserWithHttpInfo(Stream file, string externalId = default, int operationIndex = 0)
        {
            var response = _transport
                .TagDocumentByUserWithHttpInfoAsync(file, externalId, CancellationToken.None)
                .GetAwaiter().GetResult();
            return Checked("TagDocumentByUser", response);
        }

        /// <inheritdoc />
        public async Task<FileTagResultOutDTO> TagDocumentByUserAsync(Stream file, string externalId = default, int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            var response = await TagDocumentByUserWithHttpInfoAsync(file, externalId, operationIndex, cancellationToken).ConfigureAwait(false);
            return response.Data;
        }

        /// <inheritdoc />
        public async Task<ApiResponse<FileTagResultOutDTO>> TagDocumentByUserWithHttpInfoAsync(Stream file, string externalId = default, int operationIndex = 0, CancellationToken cancellationToken = default)
        {
            var response = await _transport
                .TagDocumentByUserWithHttpInfoAsync(file, externalId, cancellationToken)
                .ConfigureAwait(false);
            return Checked("TagDocumentByUser", response);
        }

        /// <summary>
        /// Applies the configured <see cref="ExceptionFactory"/> to the
        /// transport's response, exactly like every generated call site does
        /// after its HTTP request.
        /// </summary>
        private ApiResponse<FileTagResultOutDTO> Checked(string operationName, ApiResponse<FileTagResultOutDTO> response)
        {
            var exceptionFactory = _inner.ExceptionFactory;
            if (exceptionFactory != null)
            {
                var exception = exceptionFactory(operationName, response);
                if (exception != null)
                {
                    throw exception;
                }
            }

            return response;
        }
    }
}
