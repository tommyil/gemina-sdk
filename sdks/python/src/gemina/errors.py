"""Hand-written SDK error types.

Transport/HTTP errors raised by the generated client (for example
``gemina.generated.exceptions.ApiException``) pass through unwrapped.
"""

from __future__ import annotations

from typing import Any, Literal, Optional

# Why unwrap_webhook refused a delivery (contract section 6).
GeminaWebhookVerificationReason = Literal[
    "missing_header",
    "ambiguous_header",
    "invalid_timestamp",
    "timestamp_out_of_tolerance",
    "invalid_secret",
    "no_matching_signature",
    "invalid_body",
]

# Why wait_for_indexing_ready stopped (contract section 2b).
GeminaIndexingReason = Literal["unavailable", "no_state", "unknown_state", "timeout"]


class GeminaError(Exception):
    """Base class for all hand-written Gemina SDK errors.

    Attributes:
        http_status: The HTTP status of the response this error was raised
            for, when the helper read one (``submit_document``'s processing
            and malformed-response errors, and the processing error for a
            submit ``process_document`` sent); ``None`` otherwise, including
            when an overridden submit returned only a result.
        response_body: That response's body as received, as text (a body
            that is not UTF-8 is decoded with replacement characters);
            ``None`` when ``http_status`` is.
    """

    def __init__(
        self,
        *args: Any,
        http_status: Optional[int] = None,
        response_body: Optional[str] = None,
    ) -> None:
        super().__init__(*args)
        self.http_status = http_status
        self.response_body = response_body


class GeminaProcessingError(GeminaError):
    """Document processing finished with a terminal ``failed`` status.

    Attributes:
        result: The full ``DocumentProcessingResultOutDTO``. Its ``errors``
            list carries the failure details (each entry's ``error_code`` and
            ``description``), and ``meta.correlation_id`` the request's id
            when the API sent one.
    """

    def __init__(
        self,
        result: Any,
        *,
        http_status: Optional[int] = None,
        response_body: Optional[str] = None,
    ) -> None:
        self.result = result
        errors = getattr(result, "errors", None)
        super().__init__(
            "Document processing finished with status 'failed'"
            + (f": {errors!r}" if errors else ""),
            http_status=http_status,
            response_body=response_body,
        )


class GeminaTimeoutError(GeminaError):
    """The polling deadline (``timeout_seconds``) was exceeded.

    Attributes:
        correlation_id: The correlation ID of the in-flight request, a
            ``UUID``. Resume waiting with
            ``client.wait_for_processing_result(correlation_id)``.
        last_result: The last (non-terminal) result seen while polling, if any.
    """

    def __init__(self, correlation_id: Any, last_result: Optional[Any] = None) -> None:
        self.correlation_id = correlation_id
        self.last_result = last_result
        super().__init__(
            f"Timed out waiting for document processing result "
            f"(correlationId={correlation_id}). The request is still running "
            f"server-side; resume with client.wait_for_processing_result() "
            f"and this correlation id."
        )


class GeminaIndexingError(GeminaError):
    """``wait_for_indexing_ready`` stopped before the scope was searchable
    (contract section 2b).

    Attributes:
        reason: ``unavailable`` (readiness failed for the scope and it will
            not become ready: a failed extraction, no indexable content, or
            indexing skipped; a search may still find results already
            indexed), ``no_state`` (the query carried no ``indexing_state``:
            no end user was given or pinned), ``unknown_state`` (a state this
            SDK doesn't know) or ``timeout`` (the ``GeminaIndexingReason``
            type).
        external_id: The ``external_id`` waited on.
        end_user_id: The ``end_user_id`` waited on, or ``None`` when the
            session token's pinned end user was meant.
        last_meta: The query's ``QueryMetaDTO`` the error was raised for; for a
            timeout the last one received, or ``None`` when no query succeeded.
    """

    def __init__(
        self,
        reason: GeminaIndexingReason,
        message: str,
        *,
        external_id: str,
        end_user_id: Optional[str],
        last_meta: Optional[Any],
    ) -> None:
        super().__init__(message)
        self.reason: GeminaIndexingReason = reason
        self.external_id = external_id
        self.end_user_id = end_user_id
        self.last_meta = last_meta


class GeminaWebhookVerificationError(GeminaError):
    """An incoming webhook could not be verified or parsed (contract section 6).

    Attributes:
        reason: One of ``missing_header``, ``ambiguous_header``,
            ``invalid_timestamp``, ``timestamp_out_of_tolerance``,
            ``invalid_secret``, ``no_matching_signature``, ``invalid_body``
            (the ``GeminaWebhookVerificationReason`` type).
    """

    def __init__(self, reason: GeminaWebhookVerificationReason, message: str) -> None:
        super().__init__(message)
        self.reason: GeminaWebhookVerificationReason = reason
