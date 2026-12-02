"""Hand-written convenience layer on top of the generated Gemina client.

Implements the cross-language helper contract: a ``GeminaClient`` facade over
the generated ``*Api`` groups plus the headline ``process_document`` helper
(submit via the async endpoints, poll with jittered exponential backoff,
return the typed terminal result) and ``submit_document`` (the same submit,
without waiting).
"""

from __future__ import annotations

import asyncio
import copy
import json
import mimetypes
import os
import random
import time
import uuid
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Dict, FrozenSet, List, Optional, Tuple, TypeVar, Union
from uuid import UUID

import httpx
import pydantic

from gemina._version import __version__
from gemina.errors import (
    GeminaError,
    GeminaIndexingError,
    GeminaIndexingReason,
    GeminaProcessingError,
    GeminaTimeoutError,
)
from gemina.generated.api_client import ApiClient, RequestSerialized
from gemina.generated.api_response import ApiResponse
from gemina.generated.configuration import Configuration
from gemina.generated.exceptions import ApiException
from gemina.generated.rest import RESTResponse
from gemina.generated.models.add_extractions_in_dto import AddExtractionsInDTO
from gemina.generated.models.chat_query_in_dto import ChatQueryInDTO
from gemina.generated.models.chat_query_out_dto import ChatQueryOutDTO
from gemina.generated.models.document_processing_result_out_dto import (
    DocumentProcessingResultOutDTO,
)
from gemina.generated.models.upload_extraction_type_enum import UploadExtractionTypeEnum
from gemina.generated.models.model_type import ModelType
from gemina.generated.models.query_meta_dto import QueryMetaDTO
from gemina.generated.models.response_status import ResponseStatus
from gemina.generated.models.retrieval_filters_dto import RetrievalFiltersDTO
from gemina.generated.models.retrieval_query_in_dto import RetrievalQueryInDTO
from gemina.generated.models.web_document_upload_in_dto import WebDocumentUploadInDTO

DEFAULT_BASE_URL = "https://api.gemina.co"

#: The part type for each file extension the API accepts. Mirrors the
#: backend's supported formats (gemina-api-v2 src/app/common/media/formats.py);
#: keep the two in step.
_UPLOAD_MEDIA_TYPES = (
    (".pdf", "application/pdf"),
    (".png", "image/png"),
    (".jpg", "image/jpeg"),
    (".jpeg", "image/jpeg"),
    (".gif", "image/gif"),
    (".webp", "image/webp"),
    (".heic", "image/heic"),
    (".hif", "image/heic"),
    (".heif", "image/heif"),
    (".avif", "image/avif"),
)


def _register_upload_media_types() -> None:
    """Register the API's upload types with ``mimetypes``.

    The generated client types every file part with the strict
    ``mimetypes.guess_type``, whose table depends on the Python version and
    the platform: CPython 3.12 has ``.webp`` only among its non-strict types,
    no version knows ``.hif``, and the HEIC/HEIF/AVIF entries come from the
    system's MIME files where there are any (often none on Windows and macOS).
    A part guessed as ``application/octet-stream`` is refused by the
    content-type-driven FileTag endpoint with a 415. Registering the API's
    table here (the module every import path goes through) makes the guess the
    same everywhere. This mutates the process-global ``mimetypes`` registry,
    visible to the host application; the mappings are the IANA-registered
    ones, so the side effect is benign.
    """
    for extension, media_type in _UPLOAD_MEDIA_TYPES:
        mimetypes.add_type(media_type, extension)


_register_upload_media_types()

#: Statuses that end polling. ``failed`` raises; the rest are returned.
_TERMINAL_STATUSES = frozenset(
    {
        ResponseStatus.SUCCESS,
        ResponseStatus.PARTIAL,
        ResponseStatus.EMPTY,
        ResponseStatus.FAILED,
    }
)

# Module-level indirection so unit tests can substitute a fake clock.
_monotonic = time.monotonic

#: The wait knobs' defaults, shared by every helper that waits.
_DEFAULT_TIMEOUT_SECONDS = 300.0
_DEFAULT_INITIAL_INTERVAL_SECONDS = 2.0
_DEFAULT_MAX_INTERVAL_SECONDS = 15.0

#: Transient poll failures tolerated in a row before the error is rethrown.
_MAX_CONSECUTIVE_POLL_FAILURES = 3

#: What one poll of a wait returns: a processing result or a query's meta.
_Polled = TypeVar("_Polled")


@dataclass(frozen=True)
class UrlSource:
    """Marks a ``process_document`` source as a URL reference.

    URLs are submitted via ``POST /v1/documents/requests/web``; everything
    else (paths, bytes, file-like objects) goes through the multipart
    ``POST /v1/documents/requests`` endpoint.
    """

    url: str


class _ListFormApiClient:
    """The shared ``ApiClient``, seen by the helper's file submit, with one
    change: list form fields go out as one multipart part per item.

    The generated ``create_document_processing_request`` marks
    ``extraction_types`` ``csv``, so ``param_serialize`` joins two types
    into one ``a,b`` part, which the API's ``List[...] = Form(...)`` field
    rejects with a 422. Marking it ``multi`` instead would not help: the REST
    layer builds the form fields into a dict (``rest.py``), which keeps only
    the last of the repeated keys. So rather than sending the request itself
    (a second copy of the REST layer), ``param_serialize`` here drops the
    collection format of list-valued fields. The generated serializer then
    converts the list's enums to wire strings and leaves it a list, the REST
    layer hands HTTPX ``data={"extraction_types": [...]}`` beside
    ``files=[file tuple]``, and HTTPX writes one part per item and the
    ``Content-Type`` with its boundary. Booleans become ``true``/``false``
    here too, since the REST layer would send ``True``/``False``.

    Everything else stays the generated path: ``@validate_call``, the file
    conversion, headers, user agent, auth and URL from ``param_serialize``,
    the REST layer's timeout and pooled ``AsyncClient`` (reached through this
    view, never replaced), the response map and the exception types. The
    view holds no state of its own; each submit wraps the client that
    ``client.documents`` uses at that moment.

    Only the helper uses this view. Direct ``client.documents`` multipart
    calls keep the generated encoding until the generator itself is fixed.
    """

    def __init__(self, api_client: ApiClient) -> None:
        self._api_client = api_client

    def __getattr__(self, name: str) -> Any:
        return getattr(self._api_client, name)

    def param_serialize(
        self,
        *,
        post_params: List[Tuple[str, Any]],
        collection_formats: Dict[str, str],
        **kwargs: Any,
    ) -> RequestSerialized:
        list_fields = {name for name, value in post_params if isinstance(value, list)}
        return self._api_client.param_serialize(
            post_params=[(name, _form_text(value)) for name, value in post_params],
            collection_formats={
                name: collection_format
                for name, collection_format in collection_formats.items()
                if name not in list_fields
            },
            **kwargs,
        )


@dataclass(frozen=True)
class _SubmitResponse:
    """One submit response as received: its status (``None`` when the
    generated exception carried none) and body text."""

    status: Optional[int]
    body: str


class _SubmitResponseView:
    """``client.documents``' API client as one ``submit_document`` call sees
    it: the generated path, except for how a 2xx response is read.

    - The response is kept, as ``response``, for the helper's error rule. The
      view belongs to one call, so overlapping submits never share it.
    - Any 2xx body is read as the result, in one validation pass
      (``_read_result``). The generated submit maps list only 202 and 422,
      so its deserializer would return ``None`` for a 200 or 201, and its
      ``from_dict`` can raise ``TypeError`` for a body of the wrong shape.
    - A body that says ``failed`` is left unread for the helper: the result
      model requires a ``meta`` object, which the API's failed envelope may
      send as null.
    - A body that is not a JSON object, or whose result the model rejects,
      raises the malformed-response ``GeminaError`` with the status and body.

    Non-2xx responses go to the generated handler unchanged, which raises
    its ``ApiException``.
    """

    def __init__(self, api_client: Any) -> None:
        self._api_client = api_client
        self.response: Optional[_SubmitResponse] = None

    def __getattr__(self, name: str) -> Any:
        return getattr(self._api_client, name)

    def response_deserialize(
        self,
        response_data: RESTResponse,
        response_types_map: Dict[str, Optional[str]],
    ) -> ApiResponse[Any]:
        if not 200 <= response_data.status <= 299:
            return self._api_client.response_deserialize(response_data, response_types_map)
        try:
            body = response_data.data.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise GeminaError(
                "Malformed server response: the submit response body is not UTF-8 text",
                http_status=response_data.status,
                # The body as text, as the other SDKs' HTTP clients read it.
                response_body=response_data.data.decode("utf-8", errors="replace"),
            ) from exc
        self.response = _SubmitResponse(response_data.status, body)
        envelope = _json_object(body)
        if envelope is None:
            raise _malformed("the submit response body is not a JSON object", self.response)
        result: Optional[DocumentProcessingResultOutDTO] = None
        if envelope.get("status") != ResponseStatus.FAILED.value:
            try:
                result = _read_result(envelope)
            except pydantic.ValidationError as exc:
                raise _malformed(
                    "the result model can't read the submit response", self.response
                ) from exc
        return ApiResponse(
            status_code=response_data.status,
            data=result,
            headers=response_data.headers,
            raw_data=response_data.data,
        )


def _form_text(value: Any) -> Any:
    """A boolean form value as the API's ``true``/``false``; anything else
    unchanged, for the generated serializer to convert."""
    if isinstance(value, bool):
        return "true" if value else "false"
    return value


class GeminaChatConversation:
    """A stateful chat conversation that threads the server-issued
    ``session_id`` across turns, so follow-up questions keep context — you
    never touch the id yourself::

        chat = client.conversation()
        await chat.send("How much did I spend at Acme in Q1?")
        await chat.send("And the biggest invoice?")  # remembers Acme / Q1
        await chat.delete()                           # end it server-side

    A turn that carries a stale session (24h idle TTL, or after ``reset``)
    fails with the API's ``404 CHAT_SESSION_NOT_FOUND``; catch it, call
    ``reset()``, and resend to continue in a fresh conversation.
    """

    def __init__(self, chat: Any, end_user_id: Optional[str] = None) -> None:
        self._chat = chat
        self._end_user_id = end_user_id
        self._current_session_id: Optional[UUID] = None

    @property
    def session_id(self) -> Optional[UUID]:
        """The current conversation id — ``None`` before the first turn or
        after a ``reset``."""
        return self._current_session_id

    async def send(self, message: str) -> ChatQueryOutDTO:
        """Send one turn; its answer continues this conversation."""
        result = await self._chat.chat_query(
            ChatQueryInDTO(
                message=message,
                end_user_id=self._end_user_id,
                session_id=self._current_session_id,
            )
        )
        if result.session_id is not None:
            self._current_session_id = result.session_id
        return result

    def reset(self) -> None:
        """Forget the conversation locally; the next ``send`` starts a new one."""
        self._current_session_id = None

    async def delete(self) -> None:
        """End the conversation: delete it server-side (mirrors a 'New chat'
        action) and forget it locally. No-op if no turn has been sent yet."""
        session_id = self._current_session_id
        self._current_session_id = None
        if session_id is not None:
            await self._chat.delete_chat_session(session_id)


class GeminaClient:
    """Facade over the generated Gemina API client.

    Use as an async context manager so the underlying HTTP connection pool is
    closed deterministically::

        async with GeminaClient("YOUR_API_KEY") as client:
            result = await client.process_document(
                "invoice.png", [UploadExtractionTypeEnum.INVOICE_HEADERS]
            )

    The generated API groups are exposed as lazily-constructed attributes
    (``documents``, ``retrieval``, ``chat``, ``templates``, ``files``,
    ``file_tag``, ``sessions``, ``subscriptions``, ``billing``, ``webhooks``)
    — the full generated surface, zero wrapping. ``webhooks`` manages webhook
    endpoints and needs the account-login token: see ``with_session_token``.
    """

    def __init__(
        self,
        api_key: str,
        base_url: str = DEFAULT_BASE_URL,
        **options: Any,
    ) -> None:
        """Create a client authenticated with an API key (``X-API-Key``).

        ``**options`` are forwarded to the generated ``Configuration``
        (e.g. ``proxy=...``, ``ssl_ca_cert=...``, ``retries=...``).
        """
        configuration = Configuration(
            host=base_url.rstrip("/"),
            api_key={"APIKeyHeader": api_key},
            **options,
        )
        self._init_from_configuration(configuration)

    @classmethod
    def with_session_token(
        cls,
        token: str,
        base_url: str = DEFAULT_BASE_URL,
        **options: Any,
    ) -> "GeminaClient":
        """Create a client authenticated with a short-lived session token.

        Configures the ``OAuth2PasswordBearer`` scheme (``Authorization:
        Bearer <token>``) instead of the API key. Session tokens are minted
        server-side via ``client.sessions.mint_retrieval_token(...)``.

        The factory sends whatever bearer token it is given. A retrieval token
        from ``sessions`` does not reach the ``webhooks`` group, which needs the
        account-login JWT (the token the console signs in with).
        """
        configuration = Configuration(
            host=base_url.rstrip("/"),
            access_token=token,
            **options,
        )
        client = cls.__new__(cls)
        client._init_from_configuration(configuration)
        return client

    def _init_from_configuration(self, configuration: Configuration) -> None:
        self.configuration = configuration
        self.api_client = ApiClient(configuration)
        self.api_client.user_agent = f"gemina-sdk-python/{__version__}"
        self._documents: Optional[Any] = None
        self._retrieval: Optional[Any] = None
        self._chat: Optional[Any] = None
        self._templates: Optional[Any] = None
        self._files: Optional[Any] = None
        self._file_tag: Optional[Any] = None
        self._sessions: Optional[Any] = None
        self._subscriptions: Optional[Any] = None
        self._billing: Optional[Any] = None
        self._webhooks: Optional[Any] = None

    # -- lifecycle -----------------------------------------------------------

    async def __aenter__(self) -> "GeminaClient":
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.close()

    async def close(self) -> None:
        """Close the underlying HTTP connection pool."""
        await self.api_client.close()

    # -- generated API groups (lazy) ----------------------------------------

    @property
    def documents(self) -> Any:
        if self._documents is None:
            from gemina.generated.api.document_api import DocumentApi

            self._documents = DocumentApi(self.api_client)
        return self._documents

    @property
    def retrieval(self) -> Any:
        if self._retrieval is None:
            from gemina.generated.api.retrieval_api import RetrievalApi

            self._retrieval = RetrievalApi(self.api_client)
        return self._retrieval

    @property
    def chat(self) -> Any:
        if self._chat is None:
            from gemina.generated.api.chat_api import ChatApi

            self._chat = ChatApi(self.api_client)
        return self._chat

    @property
    def templates(self) -> Any:
        if self._templates is None:
            from gemina.generated.api.templates_api import TemplatesApi

            self._templates = TemplatesApi(self.api_client)
        return self._templates

    @property
    def files(self) -> Any:
        if self._files is None:
            from gemina.generated.api.files_api import FilesApi

            self._files = FilesApi(self.api_client)
        return self._files

    @property
    def file_tag(self) -> Any:
        if self._file_tag is None:
            from gemina.generated.api.file_tag_api import FileTagApi

            self._file_tag = FileTagApi(self.api_client)
        return self._file_tag

    @property
    def sessions(self) -> Any:
        if self._sessions is None:
            from gemina.generated.api.sessions_api import SessionsApi

            self._sessions = SessionsApi(self.api_client)
        return self._sessions

    @property
    def subscriptions(self) -> Any:
        if self._subscriptions is None:
            from gemina.generated.api.subscriptions_api import SubscriptionsApi

            self._subscriptions = SubscriptionsApi(self.api_client)
        return self._subscriptions

    @property
    def billing(self) -> Any:
        if self._billing is None:
            from gemina.generated.api.billing_api import BillingApi

            self._billing = BillingApi(self.api_client)
        return self._billing

    @property
    def webhooks(self) -> Any:
        if self._webhooks is None:
            from gemina.generated.api.webhooks_api import WebhooksApi

            self._webhooks = WebhooksApi(self.api_client)
        return self._webhooks

    def _documents_is_generated(self) -> bool:
        """Whether ``client.documents`` is the generated ``DocumentApi`` (or
        a subclass), the only group with an ``api_client`` the helper's
        submits can view. A replacement may have none (a URL-only group,
        say), so the helpers call it as it is. The concrete type decides,
        not ``isinstance``: a mock autospecced from ``DocumentApi`` passes
        ``isinstance`` but has no ``api_client``."""
        from gemina.generated.api.document_api import DocumentApi

        return issubclass(type(self.documents), DocumentApi)

    def _submit_api(self, api_client: Any) -> Any:
        """``client.documents`` as configured, but sending through
        ``api_client``, a view of its own client; used only by the helper's
        submits.

        A shallow copy per call keeps whatever the caller configured: a
        replaced ``api_client`` (so the submit uses the same host, auth and
        pool as the polls), a ``DocumentApi`` subclass, or an instance-level
        override of a submit method, such as a test mock. Only the copy's
        ``api_client`` changes; the generated ``DocumentApi`` holds nothing
        else, and ``client.documents`` itself is never modified. An attribute
        a subclass override rebinds on ``self`` lands on the copy; subclassing
        the generated ``DocumentApi`` is not a supported extension point.
        """
        documents = copy.copy(self.documents)
        documents.api_client = api_client
        return documents

    # -- stateful chat convenience -------------------------------------------

    def conversation(
        self, *, end_user_id: Optional[str] = None
    ) -> GeminaChatConversation:
        """Start a stateful chat ``GeminaChatConversation`` that threads the
        conversation ``session_id`` across turns for you, so follow-up
        questions keep context. The full one-shot surface stays on
        ``client.chat``.

        Args:
            end_user_id: End-user id forwarded with each turn (API-key path
                only; on the session-token path the token's signed scope wins
                server-side).
        """
        return GeminaChatConversation(self.chat, end_user_id)

    # -- the headline one-call flow ------------------------------------------

    async def process_document(
        self,
        source: Union[bytes, "os.PathLike[str]", str, Any, UrlSource],
        extraction_types: List[UploadExtractionTypeEnum],
        *,
        external_id: Optional[str] = None,
        template_id: Optional[Any] = None,
        model_type: Optional[ModelType] = None,
        thinking: Optional[bool] = None,
        evaluation: Optional[bool] = None,
        correction: Optional[bool] = None,
        include_coordinates: Optional[bool] = None,
        end_user_id: Optional[str] = None,
        timeout_seconds: float = _DEFAULT_TIMEOUT_SECONDS,
        initial_interval_seconds: float = _DEFAULT_INITIAL_INTERVAL_SECONDS,
        max_interval_seconds: float = _DEFAULT_MAX_INTERVAL_SECONDS,
        _sleep: Any = asyncio.sleep,
        _random: Any = random.random,
    ) -> DocumentProcessingResultOutDTO:
        """Submit a document, poll until terminal, return the typed result.

        Args:
            source: A file — ``pathlib.Path`` / ``str`` path / ``bytes`` /
                binary file-like object — or ``UrlSource("https://...")`` for
                a URL reference. Files go to ``POST /v1/documents/requests``;
                URLs to ``POST /v1/documents/requests/web``.
            extraction_types: Required, non-empty list of
                ``UploadExtractionTypeEnum`` values -- the upload endpoints' own
                enum, which omits ``filetag`` (the API rejects it here;
                FileTag has its own endpoints).
            external_id: Your identifier for the document (1-100 chars). The
                API requires one; a random UUID hex is generated if omitted.
            timeout_seconds: Overall polling deadline (default 300s). On
                expiry a ``GeminaTimeoutError`` is raised carrying the
                ``correlation_id``, so you can resume with
                ``wait_for_processing_result``. No wait runs past it and no
                poll starts after it; each poll's HTTP timeout is the time
                left.
            initial_interval_seconds / max_interval_seconds: Poll backoff
                knobs — the wait starts at ``initial_interval_seconds``
                (default 2.0), grows x1.5 per attempt, is capped at
                ``max_interval_seconds`` (default 15.0) from the first wait
                on, and each wait is multiplied by a random jitter factor in
                [0.8, 1.2].

        Returns:
            The terminal ``DocumentProcessingResultOutDTO`` for ``success``,
            ``partial`` and ``empty`` statuses (check ``result.status``;
            ``partial``/``empty`` still carry usable data/meta).

        Raises:
            GeminaProcessingError: Terminal ``failed`` status (``.result``
                carries the full result; its ``errors`` list has details).
                A submit refused with the API's failed envelope (any HTTP
                status, ``meta`` or not, as ``submit_document`` reads it)
                raises it too, with ``http_status``, ``response_body`` and
                the generated ``ApiException`` as ``__cause__``.
            GeminaTimeoutError: ``timeout_seconds`` exceeded
                (``.correlation_id`` + ``.last_result``).
            GeminaError: Malformed server response, read as
                ``submit_document`` reads it: a submit body it can't read (with
                ``http_status`` and ``response_body``), or a non-terminal
                submit response without a correlation ID.

        Transient poll failures (connection errors, 5xx responses that do
        not carry a terminal ``failed`` result) are retried on the same
        backoff schedule and overall deadline; after 3 consecutive failures
        the last error is rethrown unchanged. Submit errors are never
        retried. A poll the API answers with its lookup 404 (the
        correlation is missing or not this API key's) or its 403 rejecting
        the API key (``ACCESS_DENIED_ERROR``, ``IP_NOT_ALLOWED``) ends the
        wait at once with that generated ``ApiException``, unchanged.
        """
        # The submit is submit_document's, rules and all: a failed
        # envelope (any status) is the processing error, a body it can't
        # read is malformed, and a non-final result has a correlation id.
        result = await self.submit_document(
            source,
            extraction_types,
            external_id=external_id,
            template_id=template_id,
            model_type=model_type,
            thinking=thinking,
            evaluation=evaluation,
            correction=correction,
            include_coordinates=include_coordinates,
            end_user_id=end_user_id,
        )
        if result.status in _TERMINAL_STATUSES:
            return result
        correlation_id = result.meta.correlation_id if result.meta else None
        if correlation_id is None:
            # submit_document guarantees one; a subclass's override may not.
            raise _malformed("a non-final submit response has no meta.correlationId", None)

        return await self._poll_until_terminal(
            correlation_id,
            timeout_seconds=timeout_seconds,
            initial_interval_seconds=initial_interval_seconds,
            max_interval_seconds=max_interval_seconds,
            _sleep=_sleep,
            _random=_random,
            last_result=result,
        )

    async def submit_document(
        self,
        source: Union[bytes, "os.PathLike[str]", str, Any, UrlSource],
        extraction_types: List[UploadExtractionTypeEnum],
        *,
        external_id: Optional[str] = None,
        template_id: Optional[Any] = None,
        model_type: Optional[ModelType] = None,
        thinking: Optional[bool] = None,
        evaluation: Optional[bool] = None,
        correction: Optional[bool] = None,
        include_coordinates: Optional[bool] = None,
        end_user_id: Optional[str] = None,
    ) -> DocumentProcessingResultOutDTO:
        """Submit a document once and return the accepted result without
        waiting, so you can save ``meta.correlation_id`` before you wait for
        the result (``wait_for_processing_result``) or read it yourself
        (``client.documents.get_document_processing_result_by_correlation_id``).

        The request is exactly ``process_document``'s: the same endpoints,
        encoding and arguments, minus the polling knobs. It makes one
        submission, subject to the configured ``retries``, and never polls.

        Returns:
            The accepted ``DocumentProcessingResultOutDTO``: ``success``,
            ``partial`` and ``empty`` as they are; any other status
            (``pending``, ``in_process``, or one this SDK doesn't know) when
            it carries ``meta.correlation_id``.

        Raises:
            ValueError: ``extraction_types`` is empty (nothing is sent).
            GeminaProcessingError: The API's failed envelope (``status:
                "failed"`` with an ``errors`` list of objects), whatever the
                HTTP status. ``.result`` carries it; ``http_status`` and
                ``response_body`` the response; ``__cause__`` the generated
                ``ApiException`` for a non-2xx.
            ApiException: Any other non-2xx response, unchanged (a FastAPI
                422 ``detail`` list, say).
            GeminaError: Malformed server response, with ``http_status`` and
                ``response_body``: a 2xx body that is not a JSON object, says
                ``failed`` without an ``errors`` list of objects, or can't be
                read as a result; or a non-terminal status without a
                correlation id.

        An overridden submit (a ``DocumentApi`` subclass, or an instance
        attribute such as a test mock) is called as it is; when it returns
        only a result, ``http_status`` and ``response_body`` stay ``None``.
        A replaced ``client.documents`` whose type is not ``DocumentApi`` or
        a subclass (a mock autospecced from it, say) is called as it is too,
        on both routes, without a view of the response, so those two stay
        ``None``.
        """
        view = (
            _SubmitResponseView(self.documents.api_client)
            if self._documents_is_generated()
            else None
        )
        try:
            result = await self._post_document(
                source,
                extraction_types,
                external_id,
                dict(
                    template_id=template_id,
                    model_type=model_type,
                    thinking=thinking,
                    evaluation=evaluation,
                    correction=correction,
                    include_coordinates=include_coordinates,
                    end_user_id=end_user_id,
                ),
                response_view=view,
            )
        except ApiException as exc:
            _raise_if_failed_envelope(exc.status, exc.body, native=exc)
            raise
        return _accept_submission(result, view.response if view is not None else None)

    async def _post_document(
        self,
        source: Union[bytes, "os.PathLike[str]", str, Any, UrlSource],
        extraction_types: List[UploadExtractionTypeEnum],
        external_id: Optional[str],
        options: Dict[str, Any],
        *,
        response_view: Optional[_SubmitResponseView] = None,
    ) -> DocumentProcessingResultOutDTO:
        """The one submit POST, shared by ``process_document`` and
        ``submit_document``: checks the arguments and sends the document
        through the generated submit method with the helper's encoding.

        ``options`` are the endpoint's optional fields. ``response_view``
        (``submit_document``'s) is the API client the submit sends through;
        without one the generated client is used as configured. A replaced
        ``client.documents`` whose type is not ``DocumentApi`` or a subclass
        is called as it is on both routes, without the file submit's
        multipart view. Errors
        pass through as the submit raised them.
        """
        if not extraction_types:
            raise ValueError("extraction_types must be a non-empty list")
        if external_id is None:
            external_id = uuid.uuid4().hex
        if isinstance(source, UrlSource):
            documents = self.documents if response_view is None else self._submit_api(response_view)
            return await documents.create_web_document_processing_request(
                WebDocumentUploadInDTO(
                    url=source.url,
                    external_id=external_id,
                    extraction_types=extraction_types,
                    **options,
                )
            )
        documents = self.documents
        if self._documents_is_generated():
            api_client = documents.api_client if response_view is None else response_view
            documents = self._submit_api(_ListFormApiClient(api_client))
        return await documents.create_document_processing_request(
            external_id=external_id,
            extraction_types=extraction_types,
            file=_coerce_file_source(source),
            **options,
        )

    async def add_extractions_and_wait(
        self,
        document_id: Union[str, UUID],
        extraction_types: List[UploadExtractionTypeEnum],
        *,
        template_id: Optional[Any] = None,
        model_type: Optional[ModelType] = None,
        thinking: Optional[bool] = None,
        evaluation: Optional[bool] = None,
        correction: Optional[bool] = None,
        include_coordinates: Optional[bool] = None,
        timeout_seconds: float = _DEFAULT_TIMEOUT_SECONDS,
        initial_interval_seconds: float = _DEFAULT_INITIAL_INTERVAL_SECONDS,
        max_interval_seconds: float = _DEFAULT_MAX_INTERVAL_SECONDS,
        _sleep: Any = asyncio.sleep,
        _random: Any = random.random,
    ) -> DocumentProcessingResultOutDTO:
        """Add extraction types to a document Gemina already stores, then poll
        until terminal and return the typed result -- the add-on twin of
        ``process_document`` for a document you uploaded earlier (via
        ``process_document``, FileTag, or an MCP tool), addressed by its id.

        No file is re-uploaded: the stored document is re-extracted with the
        new ``extraction_types``. Billing and page limits apply per added type
        exactly as on an upload.

        Args:
            document_id: The stored document's id (from a prior upload
                response's ``meta.document_id``, a FileTag result, or
                ``client.documents.get_document(...)``).
            extraction_types: Required, non-empty list of
                ``UploadExtractionTypeEnum`` values to add.
            template_id / model_type / thinking / evaluation / correction /
            include_coordinates: The same per-extraction options as
                ``process_document``; each defaults to the account setting when
                omitted. ``template_id`` is required by (and only valid with)
                the ``custom_template`` type.
            timeout_seconds / initial_interval_seconds / max_interval_seconds:
                Poll backoff knobs, identical to ``process_document``.

        Returns:
            The terminal ``DocumentProcessingResultOutDTO`` for the document
            (``success`` / ``partial`` / ``empty``); its extractions include
            both the pre-existing and the newly added types.

        Raises:
            GeminaProcessingError: Terminal ``failed`` status (``.result``
                carries the full result).
            GeminaTimeoutError: ``timeout_seconds`` exceeded; resume with
                ``wait_for_processing_result(error.correlation_id)``.
            GeminaError: Malformed server response.
            ApiException: The add-on request itself was rejected -- e.g. 404
                (unknown document), 409 (a requested type already exists), 410
                (content purged), 422 (``custom_template`` without a
                ``template_id``), or 429 (out of credits / over quota). Never retried.

        Polling uses the response's ``poll_correlation_id`` (the document's
        owning correlation), so a transient blip during polling is retried on
        the same schedule as ``process_document``, and the poll's lookup 404
        or rejected-key 403 ends the wait at once with its ``ApiException``,
        as there.
        """
        if not extraction_types:
            raise ValueError("extraction_types must be a non-empty list")
        dto = AddExtractionsInDTO(
            extraction_types=extraction_types,
            template_id=template_id,
            model_type=model_type,
            thinking=thinking,
            evaluation=evaluation,
            correction=correction,
            include_coordinates=include_coordinates,
        )
        # The add-on POST dispatches async work; it never returns a terminal
        # `failed` processing result inline. Every ApiException here is an
        # endpoint rejection (404/409/410/422/429) — propagate it unchanged
        # rather than misreading a generic error envelope (which also carries
        # status="failed") as a processing failure.
        submitted = await self.documents.add_document_extractions(document_id, dto)
        return await self._poll_until_terminal(
            submitted.poll_correlation_id,
            timeout_seconds=timeout_seconds,
            initial_interval_seconds=initial_interval_seconds,
            max_interval_seconds=max_interval_seconds,
            _sleep=_sleep,
            _random=_random,
        )

    async def wait_for_processing_result(
        self,
        correlation_id: Union[UUID, str],
        *,
        timeout_seconds: float = _DEFAULT_TIMEOUT_SECONDS,
        initial_interval_seconds: float = _DEFAULT_INITIAL_INTERVAL_SECONDS,
        max_interval_seconds: float = _DEFAULT_MAX_INTERVAL_SECONDS,
        _sleep: Any = asyncio.sleep,
        _random: Any = random.random,
    ) -> DocumentProcessingResultOutDTO:
        """Wait for a request you submitted earlier, by the
        ``meta.correlation_id`` you saved (from ``submit_document``, or a
        ``GeminaTimeoutError``), and return its terminal result.

        It polls exactly as ``process_document`` does after its submit, with
        a deadline that starts now: the first poll after the first wait, the
        same backoff knobs, terminal handling and transient-failure retries.
        Nothing is submitted.

        Args:
            correlation_id: The request's correlation id, as a ``UUID`` or
                its text.
            timeout_seconds / initial_interval_seconds / max_interval_seconds:
                Poll backoff knobs, identical to ``process_document``.

        Returns:
            The terminal ``DocumentProcessingResultOutDTO`` for ``success``,
            ``partial`` and ``empty`` (check ``result.status``).

        Raises:
            ValueError: ``correlation_id`` is not a UUID (nothing is sent).
            GeminaProcessingError: Terminal ``failed`` status.
            GeminaTimeoutError: ``timeout_seconds`` exceeded;
                ``.correlation_id`` is the id as a ``UUID``, ``.last_result``
                the last result polled, or ``None``.
            ApiException: The API's lookup 404 (the correlation is missing
                or not this API key's) or its 403 rejecting the API key
                (``ACCESS_DENIED_ERROR``, ``IP_NOT_ALLOWED``), at once and
                unchanged.
            ApiException / httpx.HTTPError: The last of 3 consecutive poll
                failures, unchanged.
        """
        return await self._poll_until_terminal(
            UUID(str(correlation_id)),
            timeout_seconds=timeout_seconds,
            initial_interval_seconds=initial_interval_seconds,
            max_interval_seconds=max_interval_seconds,
            _sleep=_sleep,
            _random=_random,
        )

    async def wait_for_indexing_ready(
        self,
        external_id: str,
        end_user_id: Optional[str] = None,
        *,
        timeout_seconds: float = _DEFAULT_TIMEOUT_SECONDS,
        initial_interval_seconds: float = _DEFAULT_INITIAL_INTERVAL_SECONDS,
        max_interval_seconds: float = _DEFAULT_MAX_INTERVAL_SECONDS,
        _sleep: Any = asyncio.sleep,
        _random: Any = random.random,
    ) -> QueryMetaDTO:
        """Wait until the documents with ``external_id`` for ``end_user_id``
        are searchable, so a search or a chat question finds them.

        Readiness is per exact scope: every document uploaded with that
        ``external_id`` and that ``end_user_id`` has finished processing and
        has its search vectors. Only documents uploaded with an end-user id
        report it, and the end user is stored from the upload: pass
        ``end_user_id=`` to ``process_document`` / ``submit_document`` (the
        submit routes take an API key and read the end user from the
        request). A scope no document matches reads as still preparing, so a
        wrong pair waits until the timeout.

        Each attempt is one structured retrieval query (``limit`` 1, exact
        ``externalId`` and ``endUserId`` filters), which counts against the
        retrieval rate limit. Attempts follow ``process_document``'s poll
        schedule: the first after the first wait, the same backoff knobs, and
        transport/HTTP failures retried until 3 in a row.

        Args:
            external_id: The ``external_id`` the documents were uploaded with.
            end_user_id: Their ``end_user_id``. Leave it out only when this
                wait runs on a client whose session token is pinned to that
                end user: the pin supplies the end user to the query, never
                to the upload.
            timeout_seconds / initial_interval_seconds / max_interval_seconds:
                Poll backoff knobs, identical to ``process_document``.

        Returns:
            The query's ``QueryMetaDTO``, with ``indexing_state`` ``ready``.

        Raises:
            ValueError: ``external_id`` is empty (nothing is sent).
            GeminaIndexingError: ``reason`` ``unavailable`` (readiness failed
                for the scope: it will not become ready, though a search may
                still find results already indexed), ``no_state`` (the query
                carried no state: no end user given or pinned),
                ``unknown_state``, or ``timeout``. Each carries the scope and
                the last meta.
            GeminaError: Malformed server response: a query response the
                model can't read, such as one without ``meta`` or a body of
                JSON ``null``.
            ApiException / httpx.HTTPError: The last of 3 consecutive query
                failures, unchanged.
        """
        if not external_id:
            raise ValueError("external_id must be a non-empty string")
        scope = {"external_id": external_id}
        if end_user_id is not None:
            scope["end_user_id"] = end_user_id
        query = RetrievalQueryInDTO(
            mode="structured", limit=1, filters=RetrievalFiltersDTO(**scope)
        )

        async def query_meta(budget: float) -> QueryMetaDTO:
            try:
                response = await self.retrieval.retrieval_query(
                    query, _request_timeout=budget
                )
            except pydantic.ValidationError as exc:
                # The arguments are valid by construction, so the generated
                # decoder refused the response body.
                raise _malformed(_unreadable_query_reason(exc), None) from exc
            if response is None:
                # A body of JSON null decodes to no response at all.
                raise _malformed(_QUERY_WITHOUT_META, None)
            return response.meta

        def indexing_error(
            reason: GeminaIndexingReason, message: str, meta: Optional[QueryMetaDTO]
        ) -> GeminaIndexingError:
            return GeminaIndexingError(
                reason,
                f"{message} ({_describe_scope(external_id, end_user_id)})",
                external_id=external_id,
                end_user_id=end_user_id,
                last_meta=meta,
            )

        def is_ready(meta: QueryMetaDTO) -> bool:
            state = meta.indexing_state
            if state == "ready":
                return True
            if state == "preparing":
                return False
            if state == "unavailable":
                raise indexing_error(
                    "unavailable",
                    "Readiness failed for this scope and it will not become ready (a "
                    "failed extraction, no indexable content, or indexing skipped); a "
                    "search may still find results already indexed",
                    meta,
                )
            if state is None:
                raise indexing_error(
                    "no_state",
                    "The query reported no indexing state: readiness is reported only "
                    "for an external id with an end user. Pass end_user_id, or use a "
                    "session token pinned to the end user",
                    meta,
                )
            raise indexing_error(
                "unknown_state",
                f"The query reported an indexing state this SDK doesn't know: {state!r}",
                meta,
            )

        return await self._poll(
            query_meta,
            is_ready,
            lambda last: indexing_error(
                "timeout",
                f"Timed out after {timeout_seconds}s waiting for the documents to become searchable",
                last,
            ),
            timeout_seconds=timeout_seconds,
            initial_interval_seconds=initial_interval_seconds,
            max_interval_seconds=max_interval_seconds,
            _sleep=_sleep,
            _random=_random,
        )

    async def _poll_until_terminal(
        self,
        correlation_id: UUID,
        *,
        timeout_seconds: float,
        initial_interval_seconds: float,
        max_interval_seconds: float,
        _sleep: Any,
        _random: Any,
        last_result: Optional[DocumentProcessingResultOutDTO] = None,
    ) -> DocumentProcessingResultOutDTO:
        """Poll ``GET /v1/documents/results/{correlation_id}`` until a terminal
        status. Shared by ``process_document``, ``add_extractions_and_wait`` and
        ``wait_for_processing_result``.

        ``last_result`` seeds the value carried by ``GeminaTimeoutError`` if the
        deadline passes before the first successful poll -- the submit result
        for ``process_document``; ``None`` otherwise.
        """

        async def read_result(budget: float) -> DocumentProcessingResultOutDTO:
            try:
                return await self.documents.get_document_processing_result_by_correlation_id(
                    correlation_id, _request_timeout=budget
                )
            except ApiException as exc:
                # Terminal `failed` served as an HTTP error: the contract
                # error at once, never retried as a blip. A final poll
                # failure (the lookup 404, the rejected key's 403) is no
                # result: the poll rethrows it as it is.
                if not _is_final_poll_failure(exc):
                    _raise_if_failed_result(exc)
                raise

        result = await self._poll(
            read_result,
            lambda polled: polled.status in _TERMINAL_STATUSES,
            lambda last: GeminaTimeoutError(correlation_id, last),
            timeout_seconds=timeout_seconds,
            initial_interval_seconds=initial_interval_seconds,
            max_interval_seconds=max_interval_seconds,
            _sleep=_sleep,
            _random=_random,
            last=last_result,
            is_final_failure=_is_final_poll_failure,
        )
        return _finish(result)

    async def _poll(
        self,
        poll: Callable[[float], Awaitable[_Polled]],
        is_done: Callable[[_Polled], bool],
        timeout_error: Callable[[Optional[_Polled]], GeminaError],
        *,
        timeout_seconds: float,
        initial_interval_seconds: float,
        max_interval_seconds: float,
        _sleep: Any,
        _random: Any,
        last: Optional[_Polled] = None,
        is_final_failure: Callable[[Exception], bool] = lambda exc: False,
    ) -> _Polled:
        """The one wait schedule behind every helper that waits: wait with
        jittered exponential backoff, then ``poll``, until ``is_done`` says
        so; ``timeout_error(last)`` is raised once ``timeout_seconds`` pass,
        with the last value polled (or ``last`` when none was).

        Each wait starts at ``initial_interval_seconds``, grows x1.5 and is
        capped at ``max_interval_seconds`` (the first one too), times a
        jitter factor in [0.8, 1.2], and is cut to the time left. The
        deadline is checked before each wait and again before each poll, so
        no poll starts after it, and each poll is cut off when it passes (a
        response that keeps trickling in would otherwise keep the wait):
        ``poll`` gets the seconds left, its HTTP timeout, and is cancelled
        once they run out, which raises the timeout error. A transport or
        HTTP error from ``poll`` that ``is_final_failure`` picks out is
        rethrown at once, unchanged. Any other one once the deadline has
        passed (the ``httpx.TimeoutException`` that budget raises, say)
        raises the timeout error, chained to it. Before the deadline it is a
        transient failure: the schedule continues, and after
        ``_MAX_CONSECUTIVE_POLL_FAILURES`` in a row the last is rethrown
        unchanged. Anything else ``poll`` or ``is_done`` raises propagates at
        once.
        """
        deadline = _monotonic() + timeout_seconds
        interval = min(initial_interval_seconds, max_interval_seconds)
        consecutive_poll_failures = 0
        while True:
            remaining = deadline - _monotonic()
            if remaining <= 0:
                raise timeout_error(last)
            jitter = 0.8 + 0.4 * _random()
            await _sleep(min(interval * jitter, remaining))
            interval = min(interval * 1.5, max_interval_seconds)
            remaining = deadline - _monotonic()
            if remaining <= 0:
                raise timeout_error(last)
            try:
                # float(): the generated calls accept only a float timeout.
                # The HTTP timeout restarts with every chunk received, so the
                # whole poll is bounded by the time left as well.
                polled = await asyncio.wait_for(poll(float(remaining)), remaining)
            except asyncio.TimeoutError as exc:
                raise timeout_error(last) from exc
            except (ApiException, httpx.HTTPError) as exc:
                if is_final_failure(exc):
                    raise
                # A poll that fails once the deadline has passed (one cut off
                # by its budget, say) ends the wait as the timeout.
                if _monotonic() >= deadline:
                    raise timeout_error(last) from exc
                # Transient failure (a connection blip, a 5xx): keep waiting
                # on the same schedule and deadline, up to the limit.
                consecutive_poll_failures += 1
                if consecutive_poll_failures >= _MAX_CONSECUTIVE_POLL_FAILURES:
                    raise
                continue
            consecutive_poll_failures = 0
            last = polled
            if is_done(polled):
                return polled


def _describe_scope(external_id: str, end_user_id: Optional[str]) -> str:
    """The retrieval scope a readiness error is about, for its message."""
    end_user = (
        f"end_user_id {end_user_id!r}"
        if end_user_id is not None
        else "the session token's end user"
    )
    return f"external_id {external_id!r}, {end_user}"


def _finish(result: DocumentProcessingResultOutDTO) -> DocumentProcessingResultOutDTO:
    """Terminal handling: ``failed`` raises, everything terminal returns."""
    if result.status == ResponseStatus.FAILED:
        raise GeminaProcessingError(result)
    return result


#: The poll's final failures: per HTTP status, the error codes of the API's
#: failed envelope that end the wait at once, by policy.
_FINAL_POLL_FAILURE_CODES: Dict[int, FrozenSet[str]] = {
    # The correlation is missing or not the caller's (a wrong id or API key).
    404: frozenset({"CORRELATION_NOT_FOUND_ERROR"}),
    # The API key is rejected (revoked, unknown or the console's, or its user
    # disabled or unverified), or the source IP is outside its allowlist.
    403: frozenset({"ACCESS_DENIED_ERROR", "IP_NOT_ALLOWED"}),
}


def _is_final_poll_failure(exc: Exception) -> bool:
    """Whether a poll failure is final: the API's failed envelope with one of
    ``_FINAL_POLL_FAILURE_CODES`` for its HTTP status in its ``errors``.

    - 404 ``CORRELATION_NOT_FOUND_ERROR``: the correlation is missing or not
      the caller's. The first one ends the wait: an accepted correlation is
      already in the primary database the API reads, and the wait doesn't
      poll on in the hope that another key reaches it.
    - 403 ``ACCESS_DENIED_ERROR`` or ``IP_NOT_ALLOWED``: the API rejects the
      key or the caller's IP. The first one ends the wait, which doesn't poll
      on in the hope that the key or the IP changes.

    Both envelopes carry a non-null ``meta`` (the 403's an object of nulls),
    so they would otherwise read as a failed result. Not any 404 or 403: a
    processing failure replayed with its own status carries another code (a
    real failed result), and one without the envelope (a proxy, say) is a
    blip.
    """
    if not isinstance(exc, ApiException) or exc.body is None:
        return False
    codes = _FINAL_POLL_FAILURE_CODES.get(exc.status)
    envelope = None if codes is None else _json_object(exc.body)
    if codes is None or envelope is None:
        return False
    errors = envelope.get("errors")
    return isinstance(errors, list) and any(
        isinstance(error, dict) and error.get("error_code") in codes for error in errors
    )


def _raise_if_failed_result(exc: ApiException) -> None:
    """The poll's rule: convert an HTTP-error response that carries a
    terminal ``failed`` processing result into ``GeminaProcessingError``.

    The API serves terminal ``failed`` results with an error status code
    (e.g. 500), which makes the generated client raise ``ApiException``
    before the result body reaches the terminal handling. If the exception
    body parses as a ``DocumentProcessingResultOutDTO`` with status
    ``failed``, raise the contract's ``GeminaProcessingError`` carrying the
    typed result. Anything else (real transport/HTTP errors, a body that is
    not JSON or that the model can't read) passes through unwrapped. The
    model requires ``meta``, so the API's error envelope with ``meta: null``
    (a 401 or 429, say) stays a transient poll failure; a submit reads its
    response with ``_raise_if_failed_envelope`` instead.
    """
    body = getattr(exc, "body", None)
    if not body:
        return
    try:
        parsed = _read_result(json.loads(body))
    except (json.JSONDecodeError, pydantic.ValidationError):
        return
    if parsed.status == ResponseStatus.FAILED:
        raise GeminaProcessingError(parsed) from exc


def _accept_submission(
    result: Optional[DocumentProcessingResultOutDTO],
    response: Optional[_SubmitResponse],
) -> DocumentProcessingResultOutDTO:
    """``submit_document``'s rule for a submit the API accepted (2xx).

    With the response the view kept, its body decides first: a failed
    envelope raises ``GeminaProcessingError``, any other ``failed`` body is
    malformed. Without one (an overridden submit or a replaced group returned
    only a result), a ``failed`` result raises ``GeminaProcessingError`` with
    no response details. Then the submit rule: the three successful terminal
    statuses return, and every other status needs a correlation id.
    """
    if response is not None and result is None:
        # The view leaves only a ``failed`` body unread.
        _raise_if_failed_envelope(response.status, response.body)
        raise _malformed(
            "a failed submit response without an errors list of objects", response
        )
    if result.status == ResponseStatus.FAILED:
        raise GeminaProcessingError(result)
    if result.status in _TERMINAL_STATUSES:
        return result
    if result.meta is None or result.meta.correlation_id is None:
        raise _malformed(
            f"a submit response with status {result.status.value!r} has no "
            "meta.correlationId",
            response,
        )
    return result


def _raise_if_failed_envelope(
    status: Optional[int],
    body: Optional[str],
    *,
    native: Optional[ApiException] = None,
) -> None:
    """Raise ``GeminaProcessingError`` if ``body`` is the API's failed
    envelope; return for any other body.

    The envelope (``api_exception_handlers.py``) is a JSON object with
    ``status: "failed"`` and an ``errors`` list of JSON objects, sent with
    any HTTP status and with ``meta`` null or not. Its result is read from a
    copy in which a missing ``data`` is null and a missing or null ``meta``
    is ``{}``; the error keeps the body as received. A copy the result model
    still rejects raises the malformed-response ``GeminaError`` instead. A
    non-2xx response's ``native`` exception becomes the ``__cause__``.
    """
    envelope = _json_object(body) if body is not None else None
    if (
        envelope is None
        or envelope.get("status") != ResponseStatus.FAILED.value
        or not _is_list_of_objects(envelope.get("errors"))
    ):
        return
    response = _SubmitResponse(status, body)
    readable = {
        **envelope,
        "data": envelope.get("data"),
        "meta": envelope["meta"] if envelope.get("meta") is not None else {},
    }
    try:
        result = _read_result(readable)
    except pydantic.ValidationError as exc:
        raise _malformed("the result model can't read the failed submit response", response) from exc
    raise GeminaProcessingError(
        result, http_status=status, response_body=body
    ) from native


def _malformed(reason: str, response: Optional[_SubmitResponse]) -> GeminaError:
    """The malformed-response ``GeminaError``, carrying the response if any."""
    return GeminaError(
        f"Malformed server response: {reason}",
        http_status=response.status if response is not None else None,
        response_body=response.body if response is not None else None,
    )


def _read_result(value: Any) -> DocumentProcessingResultOutDTO:
    """A decoded body as the result model, in one validation pass.

    The generated ``from_dict`` builds the nested models first, so a body of
    the wrong shape can raise ``TypeError`` there (``data.extractions`` that
    is a number, say); ``model_validate`` reports every shape the model can't
    read as one ``pydantic.ValidationError``.
    """
    return DocumentProcessingResultOutDTO.model_validate(value)


_QUERY_WITHOUT_META = "the retrieval query response has no meta"


def _unreadable_query_reason(exc: pydantic.ValidationError) -> str:
    """Why the generated client couldn't read a retrieval query response: no
    ``meta`` (the model requires it; missing and null read alike), or another
    shape the model refuses."""
    if any(error["loc"] == ("meta",) and error["input"] is None for error in exc.errors()):
        return _QUERY_WITHOUT_META
    return "the result model can't read the retrieval query response"


def _json_object(body: str) -> Optional[Dict[str, Any]]:
    """The body as a JSON object, or ``None`` when it is not JSON or not an object."""
    try:
        value = json.loads(body)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _is_list_of_objects(value: Any) -> bool:
    return isinstance(value, list) and all(isinstance(item, dict) for item in value)


#: ISO-BMFF ``ftyp`` major brands mapped to a still-image extension.
#: Sequence/burst brands (``msf1``, ``hevc``, ``hevx``) are deliberately NOT
#: mapped: the API rejects burst/sequence containers, and letting them fall
#: through as anonymous octet-stream produces a clean 415 instead of
#: mislabeling them as stills the server would then choke on.
_FTYP_BRAND_EXTENSIONS = {
    b"heic": ".heic",
    b"heix": ".heic",
    b"mif1": ".heif",
    b"heim": ".heif",
    b"heis": ".heif",
    b"avif": ".avif",
    # avis (animated AVIF) is deliberately mapped, unlike the HEIF sequence
    # brands: the API accepts animated AVIF and processes its first frame.
    b"avis": ".avif",
}


def _sniff_extension(data: bytes) -> Optional[str]:
    """Best-effort magic-byte sniff of the API-supported formats.

    Used to synthesize a filename for anonymous byte sources: the documents
    ingress accepts a file on declared MIME type OR filename extension, and
    an extensionless octet-stream part satisfies neither (415). Returns
    ``None`` for anything unrecognized.
    """
    if data.startswith(b"%PDF"):
        return ".pdf"
    if data.startswith(b"\x89PNG"):
        return ".png"
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg"
    if data.startswith(b"GIF8"):
        return ".gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        return _FTYP_BRAND_EXTENSIONS.get(data[8:12])
    return None


def _name_anonymous_bytes(data: bytes) -> Union[bytes, Tuple[str, bytes]]:
    """Give nameless payload bytes a synthetic filename when sniffable.

    The generated multipart encoder sends bare ``bytes`` as
    ``filename="file"`` with ``application/octet-stream`` — extensionless and
    untyped, so the documents ingress 415s even for supported formats.
    Unrecognized data is returned unchanged (preserves current behavior).
    """
    ext = _sniff_extension(data)
    if ext is not None:
        return (f"document{ext}", data)
    return data


def _coerce_file_source(
    source: Union[bytes, "os.PathLike[str]", str, Any],
) -> Union[bytes, str, Tuple[str, bytes]]:
    """Normalize a file source into what the generated client accepts.

    The generated ``create_document_processing_request`` takes
    ``bytes | str-path | (filename, bytes)``; paths are opened and read by
    the generated client itself. Anonymous sources (bare ``bytes``, file-like
    objects without a usable ``.name``) get a sniffed ``document.<ext>``
    filename so the upload carries a recognizable extension/content type.
    """
    if isinstance(source, (bytes, bytearray)):
        return _name_anonymous_bytes(bytes(source))
    if isinstance(source, (str, os.PathLike)):
        return os.fspath(source)
    read = getattr(source, "read", None)
    if callable(read):
        data = read()
        if isinstance(data, str):
            raise GeminaError(
                "File-like sources must be opened in binary mode ('rb')"
            )
        name = getattr(source, "name", None)
        if isinstance(name, str) and name:
            return (os.path.basename(name), bytes(data))
        return _name_anonymous_bytes(bytes(data))
    raise TypeError(
        "Unsupported document source: expected bytes, a path, a binary "
        f"file-like object, or UrlSource — got {type(source).__name__}"
    )
