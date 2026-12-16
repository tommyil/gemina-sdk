"""Offline unit tests for the hand-written helper layer (contract section 3).

``process_document`` runs the whole generated stack (validation, serializer,
REST layer, response map) against a fake Gemina API behind
``httpx.MockTransport``, installed as the client's pooled ``AsyncClient``;
tests assert on the requests that would go on the network. The add-on suite
(section 6) replaces the generated ``DocumentApi`` with a fake instead, since
that path sends no multipart. No network is touched.

Tests named ``test_regression_*`` failed before the multipart list fix
(two ``extraction_types`` sent as one comma-joined part, booleans sent as
``True``/``False``); every other test is a guard that passes before and after.
"""

from __future__ import annotations

import asyncio
import json
import re
import subprocess
import sys
import uuid
from dataclasses import dataclass, field
from typing import Dict, List, Optional

import httpx
import pydantic
import pytest

import gemina.helpers as helpers
from gemina import (
    GeminaClient,
    __version__,
    GeminaError,
    GeminaIndexingError,
    GeminaProcessingError,
    GeminaTimeoutError,
    UrlSource,
)
from gemina.generated.exceptions import (
    ApiException,
    ServiceException,
    UnprocessableEntityException,
)
from gemina.generated.models.document_data_out_dto import DocumentDataOutDTO
from gemina.generated.models.document_processing_meta_out_dto import (
    DocumentProcessingMetaOutDTO,
)
from gemina.generated.models.document_processing_result_out_dto import (
    DocumentProcessingResultOutDTO,
)
from gemina.generated.models.http_validation_error import HTTPValidationError
from gemina.generated.models.model_type import ModelType
from gemina.generated.models.upload_extraction_type_enum import UploadExtractionTypeEnum
from gemina.generated.models.response_status import ResponseStatus

CORRELATION_ID = uuid.uuid4()
BASE_URL = "http://localhost:1"
SUBMIT_URL = f"{BASE_URL}/api/v1/documents/requests"
WEB_SUBMIT_URL = f"{BASE_URL}/api/v1/documents/requests/web"
POLL_URL = f"{BASE_URL}/api/v1/documents/results/{CORRELATION_ID}"

_NON_TERMINAL = {ResponseStatus.PENDING, ResponseStatus.IN_PROCESS}


def make_result(status, correlation_id=CORRELATION_ID, errors=None, data=None):
    """Build a real generated pydantic result model."""
    return DocumentProcessingResultOutDTO(
        status=status,
        meta=DocumentProcessingMetaOutDTO(correlation_id=correlation_id),
        data=data,
        errors=errors,
    )


# -- the fake API behind httpx.MockTransport ----------------------------------


@dataclass(frozen=True)
class Reply:
    """An explicit HTTP reply: a status code, a raw body and extra headers."""

    status: int
    body: str
    headers: Dict[str, str] = field(default_factory=dict)


class FakeGeminaApi:
    """The Gemina API behind ``httpx.MockTransport``.

    ``submit`` answers the first POST; ``polls`` answer the result GETs in
    order, the last one repeating. Each item is a result model (sent as
    ``202`` from submit, and from a poll ``202`` while non-terminal and
    ``200`` once terminal, as the API does), a ``Reply``, or an exception the
    transport raises (a connection error, say).
    """

    def __init__(self, submit=None, polls=()):
        self.submit = submit
        self.polls = list(polls)
        self.requests: List[httpx.Request] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if request.method == "POST":
            return self._reply(self.submit, ok_status=202)
        item = self.polls.pop(0) if len(self.polls) > 1 else self.polls[0]
        return self._reply(item, ok_status=None)

    @staticmethod
    def _reply(item, ok_status: Optional[int]) -> httpx.Response:
        if isinstance(item, Exception):
            raise item
        if isinstance(item, Reply):
            return httpx.Response(
                item.status,
                content=item.body.encode(),
                headers={"Content-Type": "application/json", **item.headers},
            )
        if ok_status is None:
            ok_status = 202 if item.status in _NON_TERMINAL else 200
        return httpx.Response(
            ok_status,
            content=item.to_json().encode(),
            headers={"Content-Type": "application/json"},
        )

    @property
    def submits(self) -> List[httpx.Request]:
        return [r for r in self.requests if r.method == "POST"]

    @property
    def polled(self) -> List[str]:
        return [str(r.url) for r in self.requests if r.method == "GET"]


def serve(client: GeminaClient, fake: FakeGeminaApi) -> httpx.AsyncClient:
    """Install the fake as the client's pooled ``AsyncClient``, before any
    request (the REST layer creates its pool lazily on the first one)."""
    pool = httpx.AsyncClient(transport=httpx.MockTransport(fake.handle))
    client.api_client.rest_client.pool_manager = pool
    return pool


@dataclass(frozen=True)
class Part:
    name: str
    value: bytes
    filename: Optional[str]
    content_type: Optional[str]


def multipart_parts(request: httpx.Request) -> List[Part]:
    """Split a captured multipart body on the boundary from its own
    ``Content-Type`` header, returning every part in wire order."""
    content_type = request.headers["Content-Type"]
    match = re.fullmatch(r"multipart/form-data; boundary=(\S+)", content_type)
    assert match, content_type
    delimiter = b"--" + match.group(1).encode()
    body = request.content
    assert body.endswith(delimiter + b"--\r\n")
    parts = []
    for chunk in body.split(delimiter)[1:-1]:
        assert chunk.startswith(b"\r\n") and chunk.endswith(b"\r\n")
        raw_headers, value = chunk[2:-2].split(b"\r\n\r\n", 1)
        headers = dict(
            line.split(": ", 1) for line in raw_headers.decode().split("\r\n")
        )
        disposition = headers["Content-Disposition"]
        filename = re.search(r'; filename="([^"]*)"', disposition)
        parts.append(
            Part(
                name=re.search(r'; name="([^"]*)"', disposition).group(1),
                value=value,
                filename=filename.group(1) if filename else None,
                content_type=headers.get("Content-Type"),
            )
        )
    return parts


def text_fields(parts: List[Part]) -> List[tuple]:
    """The non-file parts as ``(name, text)`` pairs, in wire order."""
    return [(p.name, p.value.decode()) for p in parts if p.filename is None]


class Recorder:
    """Records the wait durations passed to the injected sleep."""

    def __init__(self, clock=None):
        self.waits = []
        self.clock = clock

    async def sleep(self, seconds):
        self.waits.append(seconds)
        if self.clock is not None:
            self.clock.advance(seconds)


class FakeClock:
    def __init__(self):
        self.now = 0.0

    def advance(self, seconds):
        self.now += seconds

    def monotonic(self):
        return self.now


@pytest.fixture
def raised_api_errors(monkeypatch) -> List[ApiException]:
    """Every exception the generated response handler raises, in order, so a
    test can check the helper re-raises that same instance."""
    raised: List[ApiException] = []
    from_response = ApiException.from_response.__func__

    def spy(cls, **kwargs):
        try:
            return from_response(cls, **kwargs)
        except ApiException as exc:
            raised.append(exc)
            raise

    monkeypatch.setattr(ApiException, "from_response", classmethod(spy))
    return raised


@pytest.fixture
def client():
    return GeminaClient("test-api-key", base_url=BASE_URL)


def install(client, fake):
    client._documents = fake


# -- 0. the file submit on the wire -------------------------------------------

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 8
TEMPLATE_ID = uuid.uuid4()


async def test_regression_two_types_send_one_bare_part_per_value(client, tmp_path):
    """Regression: two extraction types were one ``a,b`` part (a live 422)."""
    doc = tmp_path / "invoice.png"
    doc.write_bytes(PNG_BYTES)
    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, fake)

    await client.process_document(
        doc,
        [
            UploadExtractionTypeEnum.INVOICE_HEADERS,
            UploadExtractionTypeEnum.INVOICE_LINE_ITEMS,
        ],
        external_id="inv-42",
        _sleep=None,
        _random=None,
    )

    (submit,) = fake.submits
    parts = multipart_parts(submit)
    assert [
        value for name, value in text_fields(parts) if name == "extraction_types"
    ] == ["invoice_headers", "invoice_line_items"]


async def test_regression_booleans_are_lowercase_text_including_false(client):
    """Regression: booleans went out as ``True``/``False``."""
    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, fake)

    await client.process_document(
        PNG_BYTES,
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
        thinking=True,
        evaluation=False,
        correction=False,
        include_coordinates=True,
        _sleep=None,
        _random=None,
    )

    fields = text_fields(multipart_parts(fake.submits[0]))
    # Every value under each name, so a duplicate or extra part also fails.
    for name, expected in (("thinking", "true"), ("evaluation", "false"),
                           ("correction", "false"), ("include_coordinates", "true")):
        assert [value for part, value in fields if part == name] == [expected], name


async def test_file_submit_wire_scalars_file_host_auth_and_user_agent(client, tmp_path):
    """Guard: every other part, the URL, auth, UA and the shared pool."""
    doc = tmp_path / "invoice.png"
    doc.write_bytes(PNG_BYTES)
    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    pool = serve(client, fake)

    await client.process_document(
        doc,
        [UploadExtractionTypeEnum.CUSTOM_TEMPLATE],
        external_id="inv-42",
        template_id=TEMPLATE_ID,
        model_type=ModelType.VELOX,
        _sleep=None,
        _random=None,
    )

    (submit,) = fake.submits
    assert str(submit.url) == SUBMIT_URL
    assert submit.headers["X-API-Key"] == "test-api-key"
    assert submit.headers["User-Agent"] == f"gemina-sdk-python/{__version__}"
    assert submit.headers["Accept"] == "application/json"
    # The REST layer's own timeout, so the request went through it.
    assert submit.extensions["timeout"]["read"] == 300
    # The shared pool served the request and is still the client's pool.
    assert client.api_client.rest_client.pool_manager is pool

    parts = multipart_parts(submit)
    # Options left out (the four booleans, end_user_id) are not sent at all;
    # every value is plain text. Booleans: see the regression test above.
    assert sorted(text_fields(parts)) == sorted(
        [
            ("external_id", "inv-42"),
            ("extraction_types", "custom_template"),
            ("model_type", "velox"),
            ("template_id", str(TEMPLATE_ID)),
        ]
    )
    (file_part,) = [p for p in parts if p.filename is not None]
    assert file_part.name == "file"
    assert file_part.filename == "invoice.png"
    assert file_part.content_type == "image/png"
    assert file_part.value == PNG_BYTES


@pytest.mark.parametrize(
    ("source", "filename", "content_type"),
    [
        # Sniffable bytes get a synthetic name with the sniffed extension.
        (PNG_BYTES, "document.png", "image/png"),
        # Unrecognised bytes keep the generated client's bare-bytes naming.
        (b"data", "file", "application/octet-stream"),
    ],
)
async def test_raw_bytes_filename_and_mime_on_the_wire(
    client, source, filename, content_type
):
    """Guard: what an anonymous byte source is named on the wire."""
    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, fake)

    await client.process_document(
        source, [UploadExtractionTypeEnum.OCR], _sleep=None, _random=None
    )

    (file_part,) = [p for p in multipart_parts(fake.submits[0]) if p.filename]
    assert (file_part.filename, file_part.content_type) == (filename, content_type)
    assert file_part.value == source


async def test_filename_bytes_tuple_is_not_a_supported_source(client):
    """Guard: ``(filename, bytes)`` is not part of the public signature; pass
    a path or a named binary file object to choose the filename."""
    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, fake)

    with pytest.raises(TypeError, match="Unsupported document source"):
        await client.process_document(
            ("invoice.png", PNG_BYTES), [UploadExtractionTypeEnum.OCR]
        )
    assert fake.requests == []


async def test_string_boolean_fails_local_validation_without_a_request(client):
    """Guard: ``thinking="false"`` (a string, as the raw-HTTP tutorial builds
    it) is refused by the generated ``@validate_call`` before any request; a
    bypassed validation would turn it into a paid submit."""
    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, fake)

    with pytest.raises(pydantic.ValidationError):
        await client.process_document(
            PNG_BYTES,
            [UploadExtractionTypeEnum.INVOICE_HEADERS],
            thinking="false",
        )
    assert fake.requests == []


# -- 1. happy path -----------------------------------------------------------


async def test_happy_path_submit_two_nonterminal_polls_then_success(client):
    success = make_result(
        ResponseStatus.SUCCESS, data=DocumentDataOutDTO(extractions=[])
    )
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[
            make_result(ResponseStatus.IN_PROCESS),
            make_result(ResponseStatus.PENDING),
            success,
        ],
    )
    serve(client, fake)
    recorder = Recorder()

    result = await client.process_document(
        b"%PDF-fake",
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
        _sleep=recorder.sleep,
        _random=lambda: 0.5,  # jitter factor exactly 1.0
    )

    assert result.model_dump() == success.model_dump()
    assert result.status == ResponseStatus.SUCCESS
    # submitted once (202) via the file endpoint, never via web
    assert [str(r.url) for r in fake.submits] == [SUBMIT_URL]
    # polled with the correlation id from the submit response, three times
    assert fake.polled == [POLL_URL] * 3
    assert len(recorder.waits) == 3


async def test_submit_already_terminal_skips_polling(client):
    success = make_result(ResponseStatus.SUCCESS)
    fake = FakeGeminaApi(submit=success)
    serve(client, fake)

    result = await client.process_document(
        b"data", [UploadExtractionTypeEnum.OCR], _sleep=None, _random=None
    )

    assert result.model_dump() == success.model_dump()
    assert fake.polled == []


# -- 2. terminal failed ------------------------------------------------------


async def test_failed_raises_processing_error_with_result(client):
    failed = make_result(ResponseStatus.FAILED, errors=[{"code": "unreadable"}])
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[failed],
    )
    serve(client, fake)
    recorder = Recorder()

    with pytest.raises(GeminaProcessingError) as excinfo:
        await client.process_document(
            b"data",
            [UploadExtractionTypeEnum.INVOICE_HEADERS],
            _sleep=recorder.sleep,
            _random=lambda: 0.5,
        )

    assert excinfo.value.result.model_dump() == failed.model_dump()
    assert excinfo.value.result.errors == [{"code": "unreadable"}]


async def test_failed_on_submit_raises_without_polling(client):
    failed = make_result(ResponseStatus.FAILED, errors=[{"code": "bad_file"}])
    fake = FakeGeminaApi(submit=failed)
    serve(client, fake)

    with pytest.raises(GeminaProcessingError) as excinfo:
        await client.process_document(
            b"data", [UploadExtractionTypeEnum.INVOICE_HEADERS], _sleep=None, _random=None
        )

    assert excinfo.value.result.model_dump() == failed.model_dump()
    assert fake.polled == []


async def test_failed_result_served_as_500_on_submit_raises_processing_error(client):
    """Guard: a terminal ``failed`` body on a 500 submit (the generated map has
    no 500) becomes ``GeminaProcessingError``, sent exactly once."""
    failed = make_result(ResponseStatus.FAILED, errors=[{"code": "engine_error"}])
    fake = FakeGeminaApi(submit=Reply(500, failed.to_json()))
    serve(client, fake)

    with pytest.raises(GeminaProcessingError) as excinfo:
        await client.process_document(
            b"data", [UploadExtractionTypeEnum.INVOICE_HEADERS], _sleep=None, _random=None
        )

    assert excinfo.value.result.errors == [{"code": "engine_error"}]
    assert isinstance(excinfo.value.__cause__, ServiceException)
    assert len(fake.submits) == 1
    assert fake.polled == []


async def test_field_error_422_raises_unprocessable_with_validation_error(
    client, raised_api_errors
):
    """Guard: FastAPI's field-error 422 stays the generated
    ``UnprocessableEntityException`` carrying ``HTTPValidationError``."""
    body = {
        "detail": [
            {
                "loc": ["body", "extraction_types", 0],
                "msg": "Input should be 'ocr', 'invoice_headers' or ...",
                "type": "enum",
            }
        ]
    }
    fake = FakeGeminaApi(submit=Reply(422, json.dumps(body)))
    serve(client, fake)

    with pytest.raises(UnprocessableEntityException) as excinfo:
        await client.process_document(
            b"data", [UploadExtractionTypeEnum.INVOICE_HEADERS], _sleep=None, _random=None
        )

    assert excinfo.value is raised_api_errors[0]
    assert isinstance(excinfo.value.data, HTTPValidationError)
    assert excinfo.value.data.detail[0].loc[1].actual_instance == "extraction_types"
    assert len(fake.submits) == 1
    assert fake.polled == []


async def test_business_rule_422_raises_processing_error_with_result(client):
    """Guard: a business-rule 422 (the API's failed envelope with an object
    ``meta``, as for an undersized file) becomes ``GeminaProcessingError``."""
    body = {
        "status": "failed",
        "meta": {"externalId": None, "correlationId": None, "userId": None},
        "data": None,
        "errors": [
            {
                "error_code": "UNPROCESSABLE_ERROR",
                "description": "File size cannot be lower than 1KB. "
                "Please try uploading a larger file.",
            }
        ],
    }
    fake = FakeGeminaApi(submit=Reply(422, json.dumps(body)))
    serve(client, fake)

    with pytest.raises(GeminaProcessingError) as excinfo:
        await client.process_document(
            b"data", [UploadExtractionTypeEnum.INVOICE_HEADERS], _sleep=None, _random=None
        )

    assert excinfo.value.result.status == ResponseStatus.FAILED
    assert excinfo.value.result.errors[0]["error_code"] == "UNPROCESSABLE_ERROR"
    assert isinstance(excinfo.value.__cause__, UnprocessableEntityException)
    assert len(fake.submits) == 1


# -- 3. timeout ---------------------------------------------------------------


async def test_timeout_raises_with_correlation_id_and_last_result(
    client, monkeypatch
):
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)
    last = make_result(ResponseStatus.IN_PROCESS)
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.PENDING),
        polls=[last],  # never terminal
    )
    serve(client, fake)
    recorder = Recorder(clock=clock)

    with pytest.raises(GeminaTimeoutError) as excinfo:
        await client.process_document(
            b"data",
            [UploadExtractionTypeEnum.INVOICE_HEADERS],
            timeout_seconds=6.0,
            _sleep=recorder.sleep,
            _random=lambda: 0.5,
        )

    # wait 2.0 (t=2), poll; wait 3.0 (t=5), poll; the third wait is cut to the
    # 1.0 left (t=6) and the deadline ends it: no request after the deadline
    assert excinfo.value.correlation_id == CORRELATION_ID
    assert excinfo.value.last_result.model_dump() == last.model_dump()
    assert fake.polled == [POLL_URL] * 2
    assert recorder.waits == pytest.approx([2.0, 3.0, 1.0])


# -- 4. backoff schedule -------------------------------------------------------


async def test_backoff_schedule_grows_1_5x_capped_at_max(client):
    n_polls = 8
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[make_result(ResponseStatus.IN_PROCESS)] * (n_polls - 1)
        + [make_result(ResponseStatus.SUCCESS)],
    )
    serve(client, fake)
    recorder = Recorder()

    await client.process_document(
        b"data",
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
        _sleep=recorder.sleep,
        _random=lambda: 0.5,  # jitter factor exactly 1.0
    )

    assert recorder.waits == pytest.approx(
        [2.0, 3.0, 4.5, 6.75, 10.125, 15.0, 15.0, 15.0]
    )


async def test_backoff_jitter_stays_within_bounds(client):
    # cycle through the extremes and a midpoint of random()'s range
    randoms = [0.0, 1.0, 0.25, 0.75, 0.5, 0.0, 1.0]
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[make_result(ResponseStatus.IN_PROCESS)] * (len(randoms) - 1)
        + [make_result(ResponseStatus.SUCCESS)],
    )
    serve(client, fake)
    recorder = Recorder()
    values = iter(randoms)

    await client.process_document(
        b"data",
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
        _sleep=recorder.sleep,
        _random=lambda: next(values),
    )

    nominal = [2.0, 3.0, 4.5, 6.75, 10.125, 15.0, 15.0]
    expected = [n * (0.8 + 0.4 * r) for n, r in zip(nominal, randoms)]
    assert recorder.waits == pytest.approx(expected)
    eps = 1e-9  # FP noise: 0.8 + 0.4*1.0 == 1.2000000000000002
    for wait, n in zip(recorder.waits, nominal):
        assert 0.8 * n - eps <= wait <= 1.2 * n + eps


async def test_custom_polling_knobs(client):
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[make_result(ResponseStatus.IN_PROCESS)] * 3
        + [make_result(ResponseStatus.SUCCESS)],
    )
    serve(client, fake)
    recorder = Recorder()

    await client.process_document(
        b"data",
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
        initial_interval_seconds=1.0,
        max_interval_seconds=2.0,
        _sleep=recorder.sleep,
        _random=lambda: 0.5,
    )

    assert recorder.waits == pytest.approx([1.0, 1.5, 2.0, 2.0])


# -- 5. URL source routes to the web endpoint ---------------------------------

SAMPLE_URL = (
    "https://api.gemina.co/api/v1/users/tutorial-samples/invoice/2/"
    "sample-invoice-1.png"
)


async def test_url_source_sends_json_with_external_id_to_web_endpoint(client):
    """Guard: the URL submit's JSON body carries ``externalId``."""
    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, fake)

    await client.process_document(
        UrlSource(SAMPLE_URL),
        [
            UploadExtractionTypeEnum.INVOICE_HEADERS,
            UploadExtractionTypeEnum.INVOICE_LINE_ITEMS,
        ],
        external_id="inv-42",
        end_user_id="user-7",
        evaluation=False,
        _sleep=None,
        _random=None,
    )

    (submit,) = fake.submits
    assert str(submit.url) == WEB_SUBMIT_URL
    assert submit.headers["Content-Type"] == "application/json"
    assert submit.headers["X-API-Key"] == "test-api-key"
    # The helper passes every option to the DTO, so options left out go as
    # explicit nulls, which the API reads as "use the account setting".
    assert json.loads(submit.content) == {
        "url": SAMPLE_URL,
        "externalId": "inv-42",
        "endUserId": "user-7",
        "extractionTypes": ["invoice_headers", "invoice_line_items"],
        "evaluation": False,
        "thinking": None,
        "correction": None,
        "includeCoordinates": None,
        "modelType": None,
        "templateId": None,
    }
    assert "external_id" not in json.loads(submit.content)


async def test_url_source_generates_external_id_when_omitted(client):
    """Guard: an omitted id goes out as a generated ``externalId``."""
    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, fake)

    await client.process_document(
        UrlSource(SAMPLE_URL),
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
        _sleep=None,
        _random=None,
    )

    body = json.loads(fake.submits[0].content)
    assert "external_id" not in body
    assert isinstance(body["externalId"], str)
    assert uuid.UUID(hex=body["externalId"]).hex == body["externalId"]


async def test_guard_file_submit_follows_a_replaced_documents_client(client):
    """Guard: with ``client.documents.api_client`` replaced, the file
    submit and the polls both use the replacement. A file submit that kept
    the constructor's client would upload the document to another account."""
    from gemina.generated.api_client import ApiClient
    from gemina.generated.configuration import Configuration

    original = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, original)
    replacement = ApiClient(
        Configuration(host="http://doc.test", api_key={"APIKeyHeader": "key-b"})
    )
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[make_result(ResponseStatus.SUCCESS)],
    )
    replacement.rest_client.pool_manager = httpx.AsyncClient(
        transport=httpx.MockTransport(fake.handle)
    )
    client.documents.api_client = replacement

    await client.process_document(
        PNG_BYTES,
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
        _sleep=Recorder().sleep,
        _random=lambda: 0.5,
    )

    assert original.requests == []
    assert [(r.method, str(r.url), r.headers["X-API-Key"]) for r in fake.requests] == [
        ("POST", "http://doc.test/api/v1/documents/requests", "key-b"),
        ("GET", f"http://doc.test/api/v1/documents/results/{CORRELATION_ID}", "key-b"),
    ]


async def test_guard_instance_override_of_the_file_submit_is_called(client):
    """Guard: an instance-level override of
    ``client.documents.create_document_processing_request`` (a test mock,
    say) is called, and nothing goes on the wire."""
    from unittest.mock import AsyncMock

    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, fake)
    submit = AsyncMock(return_value=make_result(ResponseStatus.SUCCESS))
    client.documents.create_document_processing_request = submit

    result = await client.process_document(
        PNG_BYTES,
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
        external_id="inv-42",
        _sleep=None,
        _random=None,
    )

    assert result.status == ResponseStatus.SUCCESS
    submit.assert_awaited_once()
    assert submit.await_args.kwargs["external_id"] == "inv-42"
    assert submit.await_args.kwargs["extraction_types"] == [
        UploadExtractionTypeEnum.INVOICE_HEADERS
    ]
    assert fake.submits == []


async def test_regression_document_api_subclass_override_is_honoured(client):
    """Regression: a ``DocumentApi`` subclass's file-submit override was
    bypassed. Calling the generated method from the override still gets the
    one-part-per-type encoding."""
    from gemina.generated.api.document_api import DocumentApi

    calls = []

    class RecordingDocumentApi(DocumentApi):
        async def create_document_processing_request(self, **kwargs):
            calls.append(kwargs)
            return await super().create_document_processing_request(**kwargs)

    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, fake)
    client._documents = RecordingDocumentApi(client.api_client)

    await client.process_document(
        PNG_BYTES,
        [
            UploadExtractionTypeEnum.INVOICE_HEADERS,
            UploadExtractionTypeEnum.INVOICE_LINE_ITEMS,
        ],
        _sleep=None,
        _random=None,
    )

    assert len(calls) == 1
    (submit,) = fake.submits
    assert [
        value
        for name, value in text_fields(multipart_parts(submit))
        if name == "extraction_types"
    ] == ["invoice_headers", "invoice_line_items"]
    # The configured operation keeps its own client; only the per-call copy
    # carries the multipart view.
    assert client.documents.api_client is client.api_client


async def test_regression_submits_on_a_replaced_document_group_without_api_client(client):
    """Regression: ``process_document``, and then ``submit_document``, read
    ``client.documents.api_client`` before sending, so a replaced document
    group without one (as 0.17.2 allowed) failed with ``AttributeError``:
    first on URL submits, then on file submits. Both routes call it as it
    is, the file submit with the helper's arguments and no multipart view."""
    from unittest import mock

    from gemina.generated.api.document_api import DocumentApi

    class ReplacedDocuments:
        def __init__(self):
            self.submitted = []
            self.uploaded = []

        async def create_web_document_processing_request(self, dto):
            self.submitted.append(dto)
            return make_result(ResponseStatus.SUCCESS)

        async def create_document_processing_request(self, **kwargs):
            self.uploaded.append(kwargs)
            return make_result(ResponseStatus.SUCCESS)

    documents = ReplacedDocuments()
    install(client, documents)

    results = [
        await client.process_document(
            UrlSource(SAMPLE_URL), TYPES, external_id="inv-42", _sleep=None, _random=None
        ),
        await client.submit_document(UrlSource(SAMPLE_URL), TYPES, external_id="inv-43"),
        await client.process_document(
            PNG_BYTES, TYPES, external_id="inv-44", _sleep=None, _random=None
        ),
        await client.submit_document(PNG_BYTES, TYPES, external_id="inv-45"),
    ]

    assert [result.status for result in results] == [ResponseStatus.SUCCESS] * 4
    assert [(str(dto.url), dto.external_id) for dto in documents.submitted] == [
        (SAMPLE_URL, "inv-42"),
        (SAMPLE_URL, "inv-43"),
    ]
    assert [(upload["external_id"], upload["extraction_types"], upload["file"]) for upload in documents.uploaded] == [
        ("inv-44", TYPES, ("document.png", PNG_BYTES)),
        ("inv-45", TYPES, ("document.png", PNG_BYTES)),
    ]

    # Regression: a group autospecced from DocumentApi passes isinstance but
    # has no api_client, so the helpers read it and failed with
    # AttributeError on both routes before calling the configured submit.
    autospecced = mock.create_autospec(DocumentApi, instance=True)
    autospecced.create_web_document_processing_request.return_value = make_result(ResponseStatus.SUCCESS)
    autospecced.create_document_processing_request.return_value = make_result(ResponseStatus.SUCCESS)
    install(client, autospecced)

    results = [
        await client.process_document(
            UrlSource(SAMPLE_URL), TYPES, external_id="inv-46", _sleep=None, _random=None
        ),
        await client.submit_document(UrlSource(SAMPLE_URL), TYPES, external_id="inv-47"),
        await client.process_document(
            PNG_BYTES, TYPES, external_id="inv-48", _sleep=None, _random=None
        ),
        await client.submit_document(PNG_BYTES, TYPES, external_id="inv-49"),
    ]

    assert [result.status for result in results] == [ResponseStatus.SUCCESS] * 4
    assert [
        (str(call.args[0].url), call.args[0].external_id)
        for call in autospecced.create_web_document_processing_request.await_args_list
    ] == [(SAMPLE_URL, "inv-46"), (SAMPLE_URL, "inv-47")]
    assert [
        (call.kwargs["external_id"], call.kwargs["extraction_types"], call.kwargs["file"])
        for call in autospecced.create_document_processing_request.await_args_list
    ] == [
        ("inv-48", TYPES, ("document.png", PNG_BYTES)),
        ("inv-49", TYPES, ("document.png", PNG_BYTES)),
    ]


async def test_file_like_source_uses_name_and_bytes(client, tmp_path):
    doc = tmp_path / "receipt.pdf"
    doc.write_bytes(b"%PDF-fake")
    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, fake)

    with open(doc, "rb") as handle:
        await client.process_document(
            handle,
            [UploadExtractionTypeEnum.INVOICE_HEADERS],
            _sleep=None,
            _random=None,
        )

    (file_part,) = [p for p in multipart_parts(fake.submits[0]) if p.filename]
    assert (file_part.filename, file_part.content_type) == (
        "receipt.pdf",
        "application/pdf",
    )
    assert file_part.value == b"%PDF-fake"


async def test_external_id_generated_when_omitted(client):
    fake = FakeGeminaApi(submit=make_result(ResponseStatus.SUCCESS))
    serve(client, fake)

    await client.process_document(
        b"data", [UploadExtractionTypeEnum.OCR], _sleep=None, _random=None
    )

    fields = dict(text_fields(multipart_parts(fake.submits[0])))
    assert re.fullmatch(r"[0-9a-f]{32}", fields["external_id"])


# -- 5b. anonymous byte sources get a sniffed filename ------------------------
#
# Bare bytes reach the generated multipart encoder as filename="file" with
# application/octet-stream — extensionless and untyped, so the documents
# ingress (declared MIME OR extension) 415s even for supported formats.

HEIC_BYTES = b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic"


def test_heic_bytes_get_synthetic_filename():
    assert helpers._coerce_file_source(HEIC_BYTES) == ("document.heic", HEIC_BYTES)


def test_png_bytes_get_synthetic_filename():
    assert helpers._coerce_file_source(PNG_BYTES) == ("document.png", PNG_BYTES)


@pytest.mark.parametrize(
    ("data", "ext"),
    [
        (b"%PDF-1.7 fake", ".pdf"),
        (b"\xff\xd8\xff\xe0 fake-jpeg", ".jpg"),
        (b"GIF89a fake", ".gif"),
        (b"RIFF\x00\x00\x00\x00WEBPVP8 ", ".webp"),
        (b"\x00\x00\x00\x18ftypheix" + b"\x00" * 8, ".heic"),
        (b"\x00\x00\x00\x18ftypmif1" + b"\x00" * 8, ".heif"),
        (b"\x00\x00\x00\x18ftypavif" + b"\x00" * 8, ".avif"),
    ],
)
def test_sniffed_formats_map_to_extensions(data, ext):
    assert helpers._coerce_file_source(data) == (f"document{ext}", data)


def test_unknown_bytes_pass_through_unchanged():
    # Unrecognized data keeps the historical bare-bytes behavior.
    assert helpers._coerce_file_source(b"data") == b"data"


def test_sequence_brand_bytes_pass_through_unchanged():
    # msf1 is an image-SEQUENCE (burst) brand: the API rejects burst
    # containers, so mislabeling it as a still would trade a clean 415 for a
    # confusing processing failure. Deliberately unmapped.
    msf1 = b"\x00\x00\x00\x18ftypmsf1" + b"\x00" * 8
    assert helpers._coerce_file_source(msf1) == msf1


def test_nameless_file_like_gets_synthetic_filename():
    import io

    assert helpers._coerce_file_source(io.BytesIO(HEIC_BYTES)) == (
        "document.heic",
        HEIC_BYTES,
    )


def test_nameless_file_like_with_unknown_bytes_passes_through():
    import io

    assert helpers._coerce_file_source(io.BytesIO(b"data")) == b"data"


#: The API's upload formats (gemina-api-v2 src/app/common/media/formats.py),
#: written out here rather than read from the SDK, so a mapping the SDK drops
#: fails the test.
API_UPLOAD_MEDIA_TYPES = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".heic": "image/heic",
    ".hif": "image/heic",
    ".heif": "image/heif",
    ".avif": "image/avif",
}

#: Run in a fresh interpreter: the ``mimetypes`` registry is replaced by a
#: fresh ``MimeTypes`` (only CPython's built-in table: ``init(files=[])``
#: would still read the system's files), and every tested extension is then
#: mapped to a wrong type, as an application's own registration might do,
#: before ``gemina`` is imported. CPython's table already knows most of the
#: extensions, so without that seed a missing SDK registration could pass;
#: with it, every right mapping the probe shows was made by importing the
#: SDK. It prints what the registry and the generated serializer's file parts
#: say for each extension.
_IMPORT_PROBE = """
import json, mimetypes, sys, tempfile, pathlib
mimetypes._db = mimetypes.MimeTypes()
extensions = json.loads(sys.argv[1])
for extension in extensions:
    mimetypes.add_type("application/x-wrong-before-import", extension)
import gemina
from gemina.generated.api_client import ApiClient
with tempfile.TemporaryDirectory() as directory:
    parts = {}
    for extension in extensions:
        path = pathlib.Path(directory, "scan" + extension)
        path.write_bytes(b"x")
        ((_, (_, _, part_type)),) = ApiClient().files_parameters({"file": str(path)})
        parts[extension] = part_type
print(json.dumps({
    "registry": {e: mimetypes.guess_type("scan" + e)[0] for e in extensions},
    "parts": parts,
}))
"""


def test_importing_the_sdk_registers_every_api_upload_type():
    probe = subprocess.run(
        [sys.executable, "-I", "-c", _IMPORT_PROBE, json.dumps(sorted(API_UPLOAD_MEDIA_TYPES))],
        capture_output=True,
        text=True,
        check=True,
    )
    seen = json.loads(probe.stdout)

    assert seen["registry"] == API_UPLOAD_MEDIA_TYPES
    assert seen["parts"] == API_UPLOAD_MEDIA_TYPES


@pytest.mark.parametrize(
    ("filename", "media_type"),
    [
        # Regression: CPython 3.12 has .webp only among its non-strict types,
        # so the generated client sent it as application/octet-stream.
        ("scan.webp", "image/webp"),
        # Guard against the platform: no CPython table knows .hif, and some
        # systems' MIME files map it to image/avif.
        ("scan.hif", "image/heic"),
    ],
)
async def test_generated_file_tag_upload_types_the_part_from_the_api_table(
    client, tmp_path, filename, media_type
):
    # The registry as the SDK's import left it, on this platform.
    path = tmp_path / filename
    path.write_bytes(PNG_BYTES)
    fake = FakeGeminaApi(submit=Reply(500, '{"detail": "not needed by this test"}'))
    serve(client, fake)

    with pytest.raises(ServiceException):
        await client.file_tag.tag_document(str(path))

    (part,) = multipart_parts(fake.submits[0])
    assert (part.name, part.filename, part.content_type) == ("file", filename, media_type)
    assert part.value == PNG_BYTES


async def test_failed_result_served_as_http_error_raises_processing_error(client):
    # The live API serves terminal `failed` results with an HTTP 500, which
    # the generated client turns into ServiceException before terminal
    # handling sees it. The helper must unwrap it into GeminaProcessingError.
    failed = make_result(ResponseStatus.FAILED, errors=[{"code": "engine_error"}])
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[Reply(500, failed.to_json())],
    )
    serve(client, fake)
    recorder = Recorder()

    with pytest.raises(GeminaProcessingError) as excinfo:
        await client.process_document(
            b"data",
            [UploadExtractionTypeEnum.INVOICE_HEADERS],
            _sleep=recorder.sleep,
            _random=lambda: 0.5,
        )

    assert excinfo.value.result.status == ResponseStatus.FAILED
    assert excinfo.value.result.errors == [{"code": "engine_error"}]
    assert excinfo.value.result.meta.correlation_id == CORRELATION_ID
    # terminal `failed` is never treated as transient: exactly one poll
    assert len(fake.polled) == 1


# -- transient poll failures are retried ---------------------------------------


async def test_transient_poll_errors_retried_then_success(client):
    success = make_result(ResponseStatus.SUCCESS)
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[
            Reply(503, "upstream connect error"),  # not a result body
            httpx.ConnectError("connection reset by peer"),
            success,
        ],
    )
    serve(client, fake)
    recorder = Recorder()

    result = await client.process_document(
        b"data",
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
        _sleep=recorder.sleep,
        _random=lambda: 0.5,
    )

    assert result.model_dump() == success.model_dump()
    assert fake.polled == [POLL_URL] * 3
    # backoff schedule keeps growing across failed attempts
    assert recorder.waits == pytest.approx([2.0, 3.0, 4.5])


async def test_three_consecutive_transient_errors_rethrow_last_unchanged(
    client, raised_api_errors
):
    blips = [
        Reply(503, json.dumps({"detail": f"blip {n}"}), {"X-Request-Id": f"req-{n}"})
        for n in range(3)
    ]
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=list(blips),
    )
    serve(client, fake)
    recorder = Recorder()

    with pytest.raises(ServiceException) as excinfo:
        await client.process_document(
            b"data",
            [UploadExtractionTypeEnum.INVOICE_HEADERS],
            _sleep=recorder.sleep,
            _random=lambda: 0.5,
        )

    # the last error the generated client raised, the same instance
    assert len(raised_api_errors) == 3
    assert excinfo.value is raised_api_errors[2]
    assert excinfo.value.status == 503
    assert excinfo.value.body == blips[2].body
    assert excinfo.value.headers["X-Request-Id"] == "req-2"
    assert fake.polled == [POLL_URL] * 3


async def test_transient_failure_counter_resets_on_successful_poll(client):
    blip = Reply(502, json.dumps({"detail": "lb blip"}))
    success = make_result(ResponseStatus.SUCCESS)
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[
            blip,
            blip,
            make_result(ResponseStatus.IN_PROCESS),  # resets the counter
            blip,
            blip,
            success,
        ],
    )
    serve(client, fake)
    recorder = Recorder()

    result = await client.process_document(
        b"data",
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
        _sleep=recorder.sleep,
        _random=lambda: 0.5,
    )

    assert result.model_dump() == success.model_dump()
    assert fake.polled == [POLL_URL] * 6


async def test_submit_errors_are_not_retried(client, raised_api_errors):
    body = json.dumps({"detail": "upstream down"})
    fake = FakeGeminaApi(submit=Reply(503, body, {"X-Request-Id": "req-submit"}))
    serve(client, fake)

    with pytest.raises(ServiceException) as excinfo:
        await client.process_document(
            b"data", [UploadExtractionTypeEnum.INVOICE_HEADERS], _sleep=None, _random=None
        )

    # the error the generated client raised, the same instance
    (raised,) = raised_api_errors
    assert excinfo.value is raised
    assert (excinfo.value.status, excinfo.value.body) == (503, body)
    assert excinfo.value.headers["X-Request-Id"] == "req-submit"
    assert len(fake.submits) == 1  # single attempt, passed through
    assert fake.polled == []


# -- malformed responses / bad input ------------------------------------------


async def test_nonterminal_submit_without_correlation_id_raises(client):
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS, correlation_id=None)
    )
    serve(client, fake)

    with pytest.raises(GeminaError) as excinfo:
        await client.process_document(
            b"data", [UploadExtractionTypeEnum.INVOICE_HEADERS], _sleep=None, _random=None
        )
    assert not isinstance(excinfo.value, (GeminaProcessingError, GeminaTimeoutError))


async def test_empty_extraction_types_rejected(client):
    fake = FakeGeminaApi()
    serve(client, fake)
    with pytest.raises(ValueError):
        await client.process_document(b"data", [])
    assert fake.requests == []


# -- facade wiring -------------------------------------------------------------


def test_configuration_api_key_host_and_user_agent(client):
    assert client.configuration.api_key == {"APIKeyHeader": "test-api-key"}
    assert client.configuration.host == BASE_URL
    assert client.api_client.user_agent == f"gemina-sdk-python/{__version__}"
    # Auth comes solely from Configuration's declared security schemes; the
    # facade must not inject credential default headers (every protected op
    # declares security since gemina-api-v2 PR #200).
    assert "X-API-Key" not in client.api_client.default_headers
    auth = client.configuration.auth_settings()
    assert auth["APIKeyHeader"]["value"] == "test-api-key"


def test_with_session_token_uses_bearer_scheme():
    client = GeminaClient.with_session_token("tok-123", base_url=BASE_URL)
    assert client.configuration.access_token == "tok-123"
    assert client.configuration.api_key == {}
    auth = client.configuration.auth_settings()
    assert auth["OAuth2PasswordBearer"]["value"] == "Bearer tok-123"
    assert client.api_client.user_agent == f"gemina-sdk-python/{__version__}"
    assert "Authorization" not in client.api_client.default_headers
    assert "X-API-Key" not in client.api_client.default_headers


def test_lazy_api_group_accessors(client):
    from gemina.generated.api.billing_api import BillingApi
    from gemina.generated.api.chat_api import ChatApi
    from gemina.generated.api.document_api import DocumentApi
    from gemina.generated.api.file_tag_api import FileTagApi
    from gemina.generated.api.files_api import FilesApi
    from gemina.generated.api.retrieval_api import RetrievalApi
    from gemina.generated.api.sessions_api import SessionsApi
    from gemina.generated.api.subscriptions_api import SubscriptionsApi
    from gemina.generated.api.templates_api import TemplatesApi
    from gemina.generated.api.webhooks_api import WebhooksApi

    expected = {
        "documents": DocumentApi,
        "retrieval": RetrievalApi,
        "chat": ChatApi,
        "templates": TemplatesApi,
        "files": FilesApi,
        "file_tag": FileTagApi,
        "sessions": SessionsApi,
        "subscriptions": SubscriptionsApi,
        "billing": BillingApi,
        "webhooks": WebhooksApi,
    }
    for name, cls in expected.items():
        group = getattr(client, name)
        assert isinstance(group, cls)
        assert getattr(client, name) is group  # cached
        assert group.api_client is client.api_client


async def test_endpoint_create_with_a_filter_sends_the_three_fields_by_their_names():
    from gemina.generated.models.webhook_endpoint_create_in_dto import (
        WebhookEndpointCreateInDTO,
    )

    key_id = "0d3c1e52-58f1-4c0c-a7de-0d0a3a1b2c3d"
    sent: List[httpx.Request] = []
    created = {
        "id": "5f2b7c1e-2b6b-4f0e-9a1c-3d4e5f6a7b8c", "url": "https://example.com/gemina/webhook",
        "enabled": True, "notBefore": "2026-12-04T10:00:00Z", "secret": "whsec_test",
        "scope": "selected", "apiKeyIds": [key_id], "includeConnectedApps": True, "disabledReason": None,
    }

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(201, json=created)

    client = GeminaClient.with_session_token("account-login-jwt", base_url=BASE_URL)
    client.api_client.rest_client.pool_manager = httpx.AsyncClient(transport=httpx.MockTransport(handle))

    endpoint = await client.webhooks.create_webhook_endpoint(
        WebhookEndpointCreateInDTO(
            url="https://example.com/gemina/webhook",
            scope="selected",
            api_key_ids=[key_id],
            include_connected_apps=True,
        )
    )

    assert len(sent) == 1
    assert sent[0].method == "POST"
    assert sent[0].url.path == "/api/v1/webhooks/endpoints"
    assert json.loads(sent[0].content) == {
        "url": "https://example.com/gemina/webhook",
        "scope": "selected",
        "apiKeyIds": [key_id],
        "includeConnectedApps": True,
    }
    assert (endpoint.scope, [str(k) for k in endpoint.api_key_ids], endpoint.include_connected_apps,
            endpoint.secret) == ("selected", [key_id], True, "whsec_test")


# The body staging answered GET /api/v1/enterprise/me/usage with on 2026-12-15,
# as sent but for the contract id: the times carry microseconds and no offset.
USAGE_SUMMARY_BODY = (
    '{"createdAt":null,"createdAtTimestamp":null,"contractId":"0f6d2a41-3b7e-4c58-9a10-5d2e8c7b4f13",'
    '"periodStart":"2026-12-01T00:00:00","periodEnd":"2027-01-01T00:00:00","totalUsageCents":10,'
    '"lineItems":[{"createdAt":null,"createdAtTimestamp":null,"operationType":"header","modelType":"velox",'
    '"featureType":"basic","units":6,"totalCostCents":9,"totalBeforeDiscountCents":9,"totalDiscountCents":0},'
    '{"createdAt":null,"createdAtTimestamp":null,"operationType":"index","modelType":"invictus",'
    '"featureType":"basic","units":1,"totalCostCents":1,"totalBeforeDiscountCents":1,"totalDiscountCents":0}],'
    '"dataRefreshedAt":"2026-12-15T21:19:52.214325"}'
)


def _session_client_answering(bodies: List[str], sent: List[httpx.Request]) -> GeminaClient:
    """A session-token client (the account-login JWT) whose transport records
    each request and answers 200 with the next JSON body."""
    queue = list(bodies)

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(200, content=queue.pop(0), headers={"Content-Type": "application/json"})

    client = GeminaClient.with_session_token("account-login-jwt", base_url=BASE_URL)
    client.api_client.rest_client.pool_manager = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    return client


async def test_usage_summary_reads_the_refresh_time_and_reads_null_or_a_missing_key_as_none():
    import datetime

    from gemina.generated.api.enterprise_api import EnterpriseApi

    with_null = json.loads(USAGE_SUMMARY_BODY)
    with_null["dataRefreshedAt"] = None
    without_key = json.loads(USAGE_SUMMARY_BODY)
    del without_key["dataRefreshedAt"]  # an API older than 1.18.0
    sent: List[httpx.Request] = []
    client = _session_client_answering(
        [USAGE_SUMMARY_BODY, json.dumps(with_null), json.dumps(without_key)], sent
    )
    # The facade has no enterprise accessor: the generated group, built on the
    # client's api client as the facade builds its own groups.
    enterprise = EnterpriseApi(client.api_client)

    usage = await enterprise.get_my_usage()

    assert len(sent) == 1
    assert sent[0].method == "GET"
    assert sent[0].url.path == "/api/v1/enterprise/me/usage"
    assert sent[0].headers["Authorization"] == "Bearer account-login-jwt"
    # The wire value has no offset and the model keeps it that way: a naive
    # datetime with every microsecond, read as neither UTC nor local time.
    assert usage.data_refreshed_at == datetime.datetime(2026, 12, 15, 21, 19, 52, 214325)
    assert usage.data_refreshed_at.tzinfo is None
    assert usage.total_usage_cents == 10
    assert [(item.operation_type.value, item.units) for item in usage.line_items] == [("header", 6), ("index", 1)]

    usage_with_null = await enterprise.get_my_usage()
    usage_without_key = await enterprise.get_my_usage()

    assert len(sent) == 3
    assert usage_with_null.data_refreshed_at is None
    assert usage_without_key.data_refreshed_at is None
    assert (usage_with_null.total_usage_cents, usage_without_key.total_usage_cents) == (10, 10)
    assert (len(usage_with_null.line_items), len(usage_without_key.line_items)) == (2, 2)


async def test_enterprise_transaction_reads_the_exact_amount_as_a_string():
    from gemina.generated.api.enterprise_api import EnterpriseApi

    listed = {
        "createdAt": None, "createdAtTimestamp": None,
        "servedAt": "2026-12-15T21:24:10.401122", "servedAtTimestamp": 1797369850.401122,
        "count": 2,
        "transactions": [
            {
                "id": "9b1f4c1e-6a0d-4d53-8a55-2f7a1c0e4b11", "amountCents": 2, "amountCentsDecimal": "1.35",
                "createdAt": "2026-12-15T21:10:03.512345", "createdAtTimestamp": 1797369003.512345,
                "description": "header / velox / basic", "discountCents": 0, "discountPercent": None,
                "referenceId": "3c8e2f7a-51d4-4b0a-9e6f-7d2b8a4c1e90",
                "referenceExternalId": "po-1042", "referenceFilename": "invoice-1042.pdf",
            },
            {
                "id": "c4d7a2b8-0f3e-4a61-b9d2-5e8f1a7c3d06", "amountCents": 5, "amountCentsDecimal": None,
                "createdAt": "2026-12-14T09:02:41.118203", "createdAtTimestamp": 1797238961.118203,
                "description": "line_item / invictus / thinking", "discountCents": None, "discountPercent": None,
                "referenceId": None, "referenceExternalId": None, "referenceFilename": None,
            },
        ],
    }
    sent: List[httpx.Request] = []
    client = _session_client_answering([json.dumps(listed)], sent)

    page = await EnterpriseApi(client.api_client).get_my_transactions()

    assert len(sent) == 1
    assert sent[0].method == "GET"
    assert sent[0].url.path == "/api/v1/enterprise/me/transactions"
    assert page.count == 2
    exact, older = page.transactions
    # The exact charge stays the string the API sent, never a float.
    assert isinstance(exact.amount_cents_decimal, str)
    assert exact.amount_cents_decimal == "1.35"
    assert exact.amount_cents == 2
    assert older.amount_cents_decimal is None
    assert older.amount_cents == 5


async def test_extractions_list_puts_the_time_zone_on_the_wire_under_its_own_name():
    import datetime

    empty = {
        "status": "success",
        "meta": {"count": 0, "skip": 0, "limit": 100, "sortMethod": "desc", "filters": {}},
        "data": {"extractions": []},
    }
    sent: List[httpx.Request] = []
    client = _session_client_answering([json.dumps(empty)], sent)

    listed = await client.documents.find_document_extractions_by_user(
        from_date=datetime.date(2026, 12, 1),
        to_date=datetime.date(2026, 12, 15),
        timezone="Asia/Jerusalem",
        sort_field="created_at",
    )

    assert len(sent) == 1
    assert sent[0].method == "GET"
    assert sent[0].url.path == "/api/v1/documents/extractions/user"
    # timezone sits between to_date and sort_field in the signature: each
    # value must land under its own name, and nothing else is sent.
    assert sorted(sent[0].url.params.multi_items()) == [
        ("from_date", "2026-12-01"),
        ("sort_field", "created_at"),
        ("timezone", "Asia/Jerusalem"),
        ("to_date", "2026-12-15"),
    ]
    assert listed.data.extractions == []
    assert listed.meta.count == 0


# -- 6. add_extractions_and_wait (add-on twin of process_document) ------------

import datetime as _dt

from gemina.generated.models.add_extractions_in_dto import AddExtractionsInDTO
from gemina.generated.models.document_add_extractions_out_dto import (
    DocumentAddExtractionsOutDTO,
)
from gemina.generated.models.document_add_extractions_meta_out_dto import (
    DocumentAddExtractionsMetaOutDTO,
)
from gemina.generated.models.model_type import ModelType

#: Distinct from CORRELATION_ID so tests prove the helper polls the add-on's
#: pollCorrelationId, not some other correlation.
POLL_CORRELATION_ID = uuid.uuid4()
DOCUMENT_ID = uuid.uuid4()


def make_add_on_submit(
    poll_correlation_id=POLL_CORRELATION_ID,
    status=ResponseStatus.IN_PROCESS,
    new_ids=None,
):
    """Build a real generated add-on submit response (a document view)."""
    return DocumentAddExtractionsOutDTO(
        status=status,
        data=None,
        poll_correlation_id=poll_correlation_id,
        new_extraction_ids=[uuid.uuid4()] if new_ids is None else new_ids,
        meta=DocumentAddExtractionsMetaOutDTO(
            document_id=DOCUMENT_ID,
            created_at=_dt.datetime(2026, 9, 6, tzinfo=_dt.timezone.utc),
            content_purged_at=None,
            correlation_id=poll_correlation_id,
            next=f"https://api.gemina.co/api/v1/documents/results/{poll_correlation_id}",
        ),
    )


class FakeAddOnDocumentsApi:
    """Stands in for the generated DocumentApi for the add-on flow."""

    def __init__(self, submit_result, poll_results=()):
        self.submit_result = submit_result
        self.poll_results = list(poll_results)
        self.add_on_calls = []
        self.poll_calls = []
        self.request_timeouts = []

    async def add_document_extractions(self, document_id, dto):
        self.add_on_calls.append((document_id, dto))
        return self.submit_result

    async def get_document_processing_result_by_correlation_id(
        self, correlation_id, _request_timeout=None
    ):
        self.poll_calls.append(correlation_id)
        self.request_timeouts.append(_request_timeout)
        item = self.poll_results.pop(0) if len(self.poll_results) > 1 else self.poll_results[0]
        if isinstance(item, Exception):
            raise item
        return item


async def test_add_extractions_and_wait_polls_pollcorrelation_to_terminal(client):
    success = make_result(
        ResponseStatus.SUCCESS,
        correlation_id=POLL_CORRELATION_ID,
        data=DocumentDataOutDTO(extractions=[]),
    )
    fake = FakeAddOnDocumentsApi(
        submit_result=make_add_on_submit(),
        poll_results=[make_result(ResponseStatus.IN_PROCESS, correlation_id=POLL_CORRELATION_ID), success],
    )
    install(client, fake)
    recorder = Recorder()

    result = await client.add_extractions_and_wait(
        DOCUMENT_ID,
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
        _sleep=recorder.sleep,
        _random=lambda: 0.5,
    )

    assert result is success
    # exactly one add-on request, addressed by document id
    assert len(fake.add_on_calls) == 1
    assert fake.add_on_calls[0][0] == DOCUMENT_ID
    assert isinstance(fake.add_on_calls[0][1], AddExtractionsInDTO)
    assert fake.add_on_calls[0][1].extraction_types == [
        UploadExtractionTypeEnum.INVOICE_HEADERS
    ]
    # polled the add-on's pollCorrelationId (NOT the upload correlation), twice
    assert fake.poll_calls == [POLL_CORRELATION_ID] * 2


async def test_add_extractions_and_wait_forwards_all_options(client):
    template_id = uuid.uuid4()
    fake = FakeAddOnDocumentsApi(
        submit_result=make_add_on_submit(),
        poll_results=[make_result(ResponseStatus.SUCCESS, correlation_id=POLL_CORRELATION_ID)],
    )
    install(client, fake)

    await client.add_extractions_and_wait(
        DOCUMENT_ID,
        [UploadExtractionTypeEnum.CUSTOM_TEMPLATE],
        template_id=template_id,
        model_type=ModelType.PRAETORIAN,
        thinking=True,
        evaluation=False,
        correction=True,
        include_coordinates=True,
        _sleep=Recorder().sleep,
        _random=lambda: 0.5,
    )

    dto = fake.add_on_calls[0][1]
    assert dto.template_id == template_id
    assert dto.model_type == ModelType.PRAETORIAN
    assert dto.thinking is True
    assert dto.evaluation is False
    assert dto.correction is True
    assert dto.include_coordinates is True


async def test_add_extractions_and_wait_empty_types_raises(client):
    install(client, FakeAddOnDocumentsApi(submit_result=make_add_on_submit()))
    with pytest.raises(ValueError):
        await client.add_extractions_and_wait(DOCUMENT_ID, [])


async def test_add_extractions_and_wait_failed_terminal_raises(client):
    failed = make_result(
        ResponseStatus.FAILED,
        correlation_id=POLL_CORRELATION_ID,
        errors=[{"code": "unreadable"}],
    )
    fake = FakeAddOnDocumentsApi(
        submit_result=make_add_on_submit(),
        poll_results=[failed],
    )
    install(client, fake)

    with pytest.raises(GeminaProcessingError) as excinfo:
        await client.add_extractions_and_wait(
            DOCUMENT_ID,
            [UploadExtractionTypeEnum.INVOICE_HEADERS],
            _sleep=Recorder().sleep,
            _random=lambda: 0.5,
        )
    assert excinfo.value.result is failed


async def test_add_extractions_and_wait_timeout_carries_pollcorrelation(
    client, monkeypatch
):
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)
    in_process = make_result(ResponseStatus.IN_PROCESS, correlation_id=POLL_CORRELATION_ID)
    fake = FakeAddOnDocumentsApi(
        submit_result=make_add_on_submit(),
        poll_results=[in_process],  # never terminal
    )
    install(client, fake)
    recorder = Recorder(clock=clock)

    with pytest.raises(GeminaTimeoutError) as excinfo:
        await client.add_extractions_and_wait(
            DOCUMENT_ID,
            [UploadExtractionTypeEnum.INVOICE_HEADERS],
            timeout_seconds=6.0,
            _sleep=recorder.sleep,
            _random=lambda: 0.5,
        )

    # timeout carries the add-on's pollCorrelationId (not the upload one) and
    # the last polled result; polled twice before the deadline passed (t=2,
    # t=5), each poll bounded by the budget left then, and never after it
    assert excinfo.value.correlation_id == POLL_CORRELATION_ID
    assert excinfo.value.last_result is in_process
    assert fake.poll_calls == [POLL_CORRELATION_ID] * 2
    assert fake.request_timeouts == pytest.approx([4.0, 1.0])
    assert recorder.waits == pytest.approx([2.0, 3.0, 1.0])


# -- 9. submit_document (contract §4 #9) ---------------------------------------
#
# ``test_new_*`` cover behaviour ``submit_document`` adds and fail without it
# (the method does not exist before task 5). ``test_guard_*`` pin what
# ``process_document``'s submit already did; the ``submit_document`` guards can
# only run once the method exists.

ACCEPTED_CORRELATION_ID = uuid.UUID("0b7c2a4e-58f1-4d0c-9a6e-2f4d8c1b3e57")
ATTEMPT_ID = "6f1e9d2c-3b4a-4e5f-8a7b-9c0d1e2f3a4b"
TYPES = [UploadExtractionTypeEnum.INVOICE_HEADERS]

#: The API's accepted submit body (``build_document_processing_accepted_response``).
ACCEPTED_BODY = json.dumps(
    {
        "status": "in_process",
        "data": None,
        "errors": [],
        "meta": {"correlationId": str(ACCEPTED_CORRELATION_ID), "externalId": ATTEMPT_ID},
    }
)

_ACCEPTED_META = {"correlationId": str(ACCEPTED_CORRELATION_ID)}


def failed_envelope(error_code, description, meta=_ACCEPTED_META) -> str:
    """The API's failed envelope (``build_error_response``)."""
    return json.dumps(
        {
            "status": "failed",
            "data": None,
            "meta": meta,
            "errors": [{"error_code": error_code, "description": description}],
        }
    )


async def submit_outcome(client, reply, source=PNG_BYTES, extraction_types=TYPES, **options):
    """One ``submit_document`` against ``reply``: its result or the exception
    it raised, and the fake API with its request log."""
    fake = FakeGeminaApi(submit=reply)
    serve(client, fake)
    try:
        outcome = await client.submit_document(source, extraction_types, **options)
    except Exception as exc:  # the test asserts on whatever was raised
        outcome = exc
    return outcome, fake


def assert_malformed(outcome, status, body):
    """The malformed-response ``GeminaError`` with this response, and not the
    processing error (a base ``GeminaError`` check would accept both)."""
    assert isinstance(outcome, GeminaError)
    assert not isinstance(outcome, GeminaProcessingError)
    assert str(outcome).startswith("Malformed server response")
    assert (outcome.http_status, outcome.response_body) == (status, body)


async def test_new_submit_returns_the_accepted_body_with_one_post_and_no_get(client):
    outcome, fake = await submit_outcome(client, Reply(202, ACCEPTED_BODY))

    assert outcome.status == ResponseStatus.IN_PROCESS
    assert outcome.meta.correlation_id == ACCEPTED_CORRELATION_ID
    assert [(r.method, str(r.url)) for r in fake.requests] == [("POST", SUBMIT_URL)]


async def test_new_submit_sends_the_exact_external_id_types_end_user_template_and_settings(client):
    _, fake = await submit_outcome(
        client,
        Reply(202, ACCEPTED_BODY),
        extraction_types=[
            UploadExtractionTypeEnum.CUSTOM_TEMPLATE,
            UploadExtractionTypeEnum.INVOICE_HEADERS,
        ],
        external_id=ATTEMPT_ID,
        end_user_id="end-user-7",
        template_id=TEMPLATE_ID,
        model_type=ModelType.INVICTUS,
        thinking=True,
        evaluation=False,
        correction=True,
        include_coordinates=False,
    )

    parts = multipart_parts(fake.submits[0])
    assert [(p.filename, p.value) for p in parts if p.name == "file"] == [("document.png", PNG_BYTES)]
    fields = text_fields(parts)
    assert [value for name, value in fields if name == "extraction_types"] == [
        "custom_template",
        "invoice_headers",
    ]
    assert dict(field for field in fields if field[0] != "extraction_types") == {
        "external_id": ATTEMPT_ID,
        "end_user_id": "end-user-7",
        "template_id": str(TEMPLATE_ID),
        "model_type": "invictus",
        "thinking": "true",
        "evaluation": "false",
        "correction": "true",
        "include_coordinates": "false",
    }
    assert len(fields) == 10


async def test_new_submit_url_source_reads_a_201_result_from_the_web_route(client):
    body = make_result(ResponseStatus.SUCCESS, ACCEPTED_CORRELATION_ID).to_json()
    outcome, fake = await submit_outcome(
        client, Reply(201, body), UrlSource(SAMPLE_URL), external_id=ATTEMPT_ID
    )

    assert outcome.status == ResponseStatus.SUCCESS
    assert outcome.meta.correlation_id == ACCEPTED_CORRELATION_ID
    assert [str(r.url) for r in fake.requests] == [WEB_SUBMIT_URL]
    assert json.loads(fake.submits[0].content)["externalId"] == ATTEMPT_ID


async def test_new_submit_file_reads_a_200_result(client):
    body = make_result(ResponseStatus.SUCCESS, ACCEPTED_CORRELATION_ID).to_json()
    outcome, fake = await submit_outcome(client, Reply(200, body))

    assert outcome.status == ResponseStatus.SUCCESS
    assert [str(r.url) for r in fake.requests] == [SUBMIT_URL]


async def test_new_submit_rejects_an_empty_type_list_before_any_request(client):
    outcome, fake = await submit_outcome(client, Reply(202, ACCEPTED_BODY), extraction_types=[])

    assert isinstance(outcome, ValueError)
    assert fake.requests == []


async def test_new_submit_nonterminal_without_correlation_id_is_malformed(client):
    body = json.dumps({"status": "in_process", "data": None, "meta": {}})
    outcome, _ = await submit_outcome(client, Reply(202, body))
    assert_malformed(outcome, 202, body)


async def test_new_submit_terminal_success_without_correlation_id_is_returned(client):
    body = json.dumps({"status": "success", "data": None, "meta": {}})
    outcome, _ = await submit_outcome(client, Reply(200, body))
    assert outcome.status == ResponseStatus.SUCCESS
    assert outcome.meta.correlation_id is None


async def test_new_submit_unknown_status_with_correlation_id_is_returned(client):
    body = json.dumps({"status": "queued_for_review", "data": None, "meta": _ACCEPTED_META})
    outcome, _ = await submit_outcome(client, Reply(202, body))
    assert outcome.status == ResponseStatus.UNKNOWN_DEFAULT_OPEN_API
    assert outcome.meta.correlation_id == ACCEPTED_CORRELATION_ID


async def test_new_submit_unknown_status_without_correlation_id_is_malformed(client):
    body = json.dumps({"status": "queued_for_review", "data": None, "meta": {}})
    outcome, _ = await submit_outcome(client, Reply(202, body))
    assert_malformed(outcome, 202, body)


async def test_new_submit_200_failed_raises_processing_error_with_its_response(client):
    body = failed_envelope("PROCESSING_ERROR", "unreadable document")
    outcome, _ = await submit_outcome(client, Reply(200, body))

    assert isinstance(outcome, GeminaProcessingError)
    assert (outcome.http_status, outcome.response_body) == (200, body)
    assert outcome.result.errors == [
        {"error_code": "PROCESSING_ERROR", "description": "unreadable document"}
    ]
    assert outcome.__cause__ is None


async def test_new_submit_409_and_500_with_the_same_correlation_id_differ_by_error_code(client):
    conflict, _ = await submit_outcome(
        client, Reply(409, failed_envelope("CONFLICT_ERROR", "This attempt was already submitted"))
    )
    server, _ = await submit_outcome(
        client, Reply(500, failed_envelope("INTERNAL_ERROR", "Extraction engine unavailable"))
    )

    assert isinstance(conflict, GeminaProcessingError)
    assert isinstance(server, GeminaProcessingError)
    assert conflict.result.errors[0]["error_code"] == "CONFLICT_ERROR"
    assert server.result.errors[0]["error_code"] == "INTERNAL_ERROR"
    assert conflict.result.errors[0]["description"] == "This attempt was already submitted"
    assert server.result.errors[0]["description"] == "Extraction engine unavailable"
    assert conflict.result.meta.correlation_id == ACCEPTED_CORRELATION_ID
    assert server.result.meta.correlation_id == ACCEPTED_CORRELATION_ID
    assert (conflict.http_status, server.http_status) == (409, 500)
    assert isinstance(conflict.__cause__, ApiException) and conflict.__cause__.status == 409
    assert isinstance(server.__cause__, ServiceException)


async def test_new_submit_409_with_data_and_meta_null_raises_processing_error(client):
    """Regression: the generated ``ConflictException`` escaped for the API's
    409 envelope with ``meta: null`` (a guided upload with the wrong types)."""
    body = failed_envelope("CONFLICT_ERROR", "extraction types do not match the guide", meta=None)
    outcome, _ = await submit_outcome(client, Reply(409, body))

    assert isinstance(outcome, GeminaProcessingError)
    assert (outcome.http_status, outcome.response_body) == (409, body)
    assert outcome.result.status == ResponseStatus.FAILED
    assert outcome.result.data is None
    assert outcome.result.meta.correlation_id is None
    assert outcome.result.errors == [
        {"error_code": "CONFLICT_ERROR", "description": "extraction types do not match the guide"}
    ]


async def test_new_submit_failed_envelope_without_data_key_has_a_typed_result(client):
    body = '{"status":"failed","meta":{},"errors":[{"description":"failed"}]}'
    outcome, _ = await submit_outcome(client, Reply(500, body))

    assert isinstance(outcome, GeminaProcessingError)
    assert isinstance(outcome.result, DocumentProcessingResultOutDTO)
    assert outcome.result.data is None
    assert outcome.result.errors == [{"description": "failed"}]
    assert outcome.response_body == body


async def test_new_submit_non_uuid_correlation_id_is_malformed_not_a_validation_error(client):
    body = failed_envelope("INTERNAL_ERROR", "boom", meta={"correlationId": "not-a-uuid"})
    outcome, _ = await submit_outcome(client, Reply(500, body))

    assert_malformed(outcome, 500, body)
    assert isinstance(outcome.__cause__, pydantic.ValidationError)


async def test_new_submit_2xx_result_the_model_rejects_is_malformed(client):
    body = json.dumps({"status": "in_process", "data": None, "meta": {"correlationId": "not-a-uuid"}})
    outcome, _ = await submit_outcome(client, Reply(202, body))

    assert_malformed(outcome, 202, body)
    assert isinstance(outcome.__cause__, pydantic.ValidationError)


async def test_guard_submit_fastapi_422_detail_keeps_the_generated_exception(client):
    body = json.dumps({"detail": [{"loc": ["body", "extraction_types", 0], "msg": "bad", "type": "enum"}]})
    outcome, _ = await submit_outcome(client, Reply(422, body))

    assert isinstance(outcome, UnprocessableEntityException)
    assert (outcome.status, outcome.body) == (422, body)
    # The generated 422 mapping's typed validation error, not just the raw body.
    assert isinstance(outcome.data, HTTPValidationError)
    assert outcome.data.detail[0].loc[1].actual_instance == "extraction_types"
    assert outcome.data.detail[0].msg == "bad"


@pytest.mark.parametrize(
    "body",
    ['{"status":"failed","errors":{}}', '{"status":"failed","errors":["upstream unavailable"]}'],
)
async def test_new_submit_500_failed_without_an_errors_list_of_objects_keeps_the_native_error(
    client, body
):
    outcome, _ = await submit_outcome(client, Reply(500, body))

    assert isinstance(outcome, ServiceException)
    assert (outcome.status, outcome.body) == (500, body)


async def test_new_submit_200_failed_with_string_errors_is_malformed(client):
    body = '{"status":"failed","data":null,"meta":{},"errors":["upstream unavailable"]}'
    outcome, _ = await submit_outcome(client, Reply(200, body))
    assert_malformed(outcome, 200, body)


async def test_new_submit_2xx_body_that_is_not_a_json_object_is_malformed(client):
    outcome, _ = await submit_outcome(client, Reply(200, "<html>gateway</html>"))
    assert_malformed(outcome, 200, "<html>gateway</html>")


async def test_new_submit_2xx_body_that_is_not_utf8_is_malformed(client):
    fake = FakeGeminaApi(submit=None)
    fake._reply = lambda item, ok_status: httpx.Response(200, content=b"\xff\xfe")
    serve(client, fake)

    with pytest.raises(GeminaError) as excinfo:
        await client.submit_document(PNG_BYTES, TYPES)

    assert not isinstance(excinfo.value, GeminaProcessingError)
    assert excinfo.value.http_status == 200
    # Regression: the body was left None although the status was set.
    assert excinfo.value.response_body == "\ufffd\ufffd"
    assert isinstance(excinfo.value.__cause__, UnicodeDecodeError)


async def test_guard_submit_307_without_location_keeps_the_native_error(client):
    outcome, _ = await submit_outcome(client, Reply(307, ""))

    assert type(outcome) is ApiException
    assert outcome.status == 307


async def test_new_submit_descriptionless_failure_exposes_status_and_exact_body(client):
    # Spacing and key order as sent, so only the raw text can match.
    body_500 = '{ "status": "failed", "errors": [ { "error_code": "INTERNAL_ERROR" } ], "meta": null }'
    body_200 = '{"errors":[{}],"status":"failed","data":null}'
    on_500, _ = await submit_outcome(client, Reply(500, body_500))
    on_200, _ = await submit_outcome(client, Reply(200, body_200))

    assert isinstance(on_500, GeminaProcessingError)
    assert isinstance(on_200, GeminaProcessingError)
    assert (on_500.http_status, on_500.response_body) == (500, body_500)
    assert (on_200.http_status, on_200.response_body) == (200, body_200)


async def test_new_overlapping_submits_on_one_client_keep_their_own_status_and_body(client):
    """The first submit is held after the SDK's view kept its response and
    before the helper builds its error, while a second submit completes."""
    from gemina.generated.api.document_api import DocumentApi

    held = failed_envelope("PROCESSING_ERROR", "first")
    quick = failed_envelope("INTERNAL_ERROR", "second", meta=None)
    first_captured = asyncio.Event()
    release = asyncio.Event()

    class HoldingDocumentApi(DocumentApi):
        async def create_web_document_processing_request(self, web_document_upload_in_dto, **kwargs):
            result = await super().create_web_document_processing_request(
                web_document_upload_in_dto, **kwargs
            )
            if str(web_document_upload_in_dto.url).endswith("/first.pdf"):
                first_captured.set()
                await release.wait()
            return result

    def handle(request: httpx.Request) -> httpx.Response:
        first = json.loads(request.content)["url"].endswith("/first.pdf")
        return httpx.Response(
            200 if first else 202,
            content=(held if first else quick).encode(),
            headers={"Content-Type": "application/json"},
        )

    client.api_client.rest_client.pool_manager = httpx.AsyncClient(
        transport=httpx.MockTransport(handle)
    )
    client._documents = HoldingDocumentApi(client.api_client)

    first = asyncio.create_task(
        client.submit_document(UrlSource("https://files.example.test/first.pdf"), TYPES)
    )
    await first_captured.wait()
    with pytest.raises(GeminaProcessingError) as second:
        await client.submit_document(UrlSource("https://files.example.test/second.pdf"), TYPES)
    release.set()
    with pytest.raises(GeminaProcessingError) as first_error:
        await first

    assert (second.value.http_status, second.value.response_body) == (202, quick)
    assert second.value.result.meta.correlation_id is None
    assert (first_error.value.http_status, first_error.value.response_body) == (200, held)
    assert first_error.value.result.meta.correlation_id == ACCEPTED_CORRELATION_ID


async def test_new_submit_instance_override_returning_failed_is_called_once_without_http(client):
    """The override guard above, through ``submit_document``: an overridden
    submit that returns only a result leaves the response details empty."""
    from unittest.mock import AsyncMock

    fake = FakeGeminaApi(submit=Reply(202, ACCEPTED_BODY))
    serve(client, fake)
    failed = make_result(ResponseStatus.FAILED, errors=[{"error_code": "PROCESSING_ERROR"}])
    submit = AsyncMock(return_value=failed)
    client.documents.create_document_processing_request = submit

    with pytest.raises(GeminaProcessingError) as excinfo:
        await client.submit_document(PNG_BYTES, TYPES, external_id="inv-42")

    submit.assert_awaited_once()
    assert submit.await_args.kwargs["external_id"] == "inv-42"
    assert fake.requests == []
    assert excinfo.value.result is failed
    assert (excinfo.value.http_status, excinfo.value.response_body) == (None, None)


async def test_guard_process_document_timeout_before_first_poll_keeps_the_accepted_result(
    client, monkeypatch
):
    """A slow submit (the fake clock moves while the POST is answered) then a
    deadline that passes before the first poll: the timeout carries the
    accepted result, and nothing was polled."""
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)
    fake = FakeGeminaApi(submit=Reply(202, ACCEPTED_BODY))

    def slow(request: httpx.Request) -> httpx.Response:
        clock.advance(30.0)
        return fake.handle(request)

    client.api_client.rest_client.pool_manager = httpx.AsyncClient(
        transport=httpx.MockTransport(slow)
    )

    with pytest.raises(GeminaTimeoutError) as excinfo:
        await client.process_document(
            PNG_BYTES, TYPES, timeout_seconds=0, _sleep=Recorder(clock).sleep, _random=lambda: 0.5
        )

    assert excinfo.value.correlation_id == ACCEPTED_CORRELATION_ID
    assert excinfo.value.last_result.status == ResponseStatus.IN_PROCESS
    assert excinfo.value.last_result.meta.correlation_id == ACCEPTED_CORRELATION_ID
    assert fake.polled == []


# -- 10. wait_for_processing_result: wait on a saved correlation id -----------


async def test_new_wait_for_processing_result_polls_the_saved_id_until_terminal(client):
    fake = FakeGeminaApi(
        polls=[
            make_result(ResponseStatus.PENDING),
            make_result(ResponseStatus.IN_PROCESS),
            make_result(ResponseStatus.SUCCESS),
        ]
    )
    serve(client, fake)
    recorder = Recorder()

    result = await client.wait_for_processing_result(
        CORRELATION_ID, _sleep=recorder.sleep, _random=lambda: 0.5
    )

    assert result.status == ResponseStatus.SUCCESS
    assert result.meta.correlation_id == CORRELATION_ID
    assert fake.submits == []
    assert fake.polled == [POLL_URL] * 3
    assert recorder.waits == pytest.approx([2.0, 3.0, 4.5])


async def test_new_wait_for_processing_result_takes_the_id_as_saved_text(client):
    fake = FakeGeminaApi(polls=[make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)

    result = await client.wait_for_processing_result(
        str(CORRELATION_ID), _sleep=Recorder().sleep, _random=lambda: 0.5
    )

    assert result.status == ResponseStatus.SUCCESS
    assert fake.polled == [POLL_URL]


async def test_new_wait_for_processing_result_failed_served_as_500_raises_processing_error(client):
    failed = make_result(ResponseStatus.FAILED, errors=[{"code": "engine_error"}])
    fake = FakeGeminaApi(polls=[Reply(500, failed.to_json())])
    serve(client, fake)

    with pytest.raises(GeminaProcessingError) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, _sleep=Recorder().sleep, _random=lambda: 0.5
        )

    assert excinfo.value.result.errors == [{"code": "engine_error"}]
    assert fake.polled == [POLL_URL]


async def test_new_wait_for_processing_result_timeout_carries_the_id_and_last_polled_result(
    client, monkeypatch
):
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)
    last = make_result(ResponseStatus.IN_PROCESS)
    fake = FakeGeminaApi(polls=[last])
    serve(client, fake)

    with pytest.raises(GeminaTimeoutError) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID,
            timeout_seconds=6.0,
            _sleep=Recorder(clock).sleep,
            _random=lambda: 0.5,
        )

    assert excinfo.value.correlation_id == CORRELATION_ID
    assert excinfo.value.last_result.model_dump() == last.model_dump()
    assert fake.polled == [POLL_URL] * 2  # t=2 and t=5; the deadline is t=6


async def test_new_wait_for_processing_result_deadline_before_any_poll_has_no_last_result(
    client, monkeypatch
):
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)
    fake = FakeGeminaApi(polls=[make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)

    with pytest.raises(GeminaTimeoutError) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, timeout_seconds=0, _sleep=Recorder(clock).sleep, _random=lambda: 0.5
        )

    assert excinfo.value.last_result is None
    assert fake.polled == []


async def test_new_wait_for_processing_result_retries_a_blip(client):
    fake = FakeGeminaApi(
        polls=[Reply(503, "upstream connect error"), make_result(ResponseStatus.SUCCESS)]
    )
    serve(client, fake)

    result = await client.wait_for_processing_result(
        CORRELATION_ID, _sleep=Recorder().sleep, _random=lambda: 0.5
    )

    assert result.status == ResponseStatus.SUCCESS
    assert fake.polled == [POLL_URL] * 2


async def test_known_difference_wait_for_processing_result_unreadable_200_poll_body_ends_the_wait(
    client,
):
    """Pins a known cross-SDK difference (HELPER_CONTRACT.md "One wait schedule").

    A poll failure is each SDK's own: here a generated ``ApiException`` or an
    httpx error. A 200 poll the result model can't read raises the generated
    decoder's error (a ``TypeError`` for this body), which is neither, so it
    ends the wait after one poll. C# (any error but the processing error)
    retries the same body as a transient failure.
    """
    unreadable = json.dumps(
        {
            "status": "success",
            "errors": [],
            "meta": {"correlationId": str(CORRELATION_ID)},
            "data": {"extractions": 1},
        }
    )
    fake = FakeGeminaApi(polls=[Reply(200, unreadable), make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)

    with pytest.raises(TypeError) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, _sleep=Recorder().sleep, _random=lambda: 0.5
        )

    assert not isinstance(excinfo.value, (ApiException, httpx.HTTPError, GeminaError))
    assert fake.polled == [POLL_URL]  # the queued success is never polled


# -- 11. wait_for_indexing_ready: one exact scope becomes searchable ----------

QUERY_URL = f"{BASE_URL}/api/v1/retrieval/query"


def query_meta(state) -> Dict:
    """A structured query's ``meta`` as the API sends it for an exact scope."""
    return {
        "mode": "structured",
        "count": 1,
        "skip": 0,
        "limit": 1,
        "indexingReady": None if state is None else state == "ready",
        "indexingState": state,
    }


class FakeRetrievalApi:
    """The retrieval query endpoint behind ``httpx.MockTransport``: each POST
    gets the next reply, the last one repeating. A reply is a ``meta`` dict
    (sent in a 200 query result), a ``Reply``, or an exception to raise."""

    def __init__(self, replies):
        self.replies = list(replies)
        self.requests: List[httpx.Request] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        item = self.replies.pop(0) if len(self.replies) > 1 else self.replies[0]
        if isinstance(item, Exception):
            raise item
        if isinstance(item, Reply):
            return httpx.Response(
                item.status, content=item.body.encode(), headers={"Content-Type": "application/json"}
            )
        return httpx.Response(200, json={"items": [], "meta": item})

    @property
    def bodies(self) -> List[Dict]:
        return [json.loads(r.content) for r in self.requests]


async def wait_ready(client, replies, *args, **kwargs):
    """One ``wait_for_indexing_ready`` against ``replies``: its meta or the
    exception it raised, the fake, and the waits it asked for."""
    fake = FakeRetrievalApi(replies)
    serve(client, fake)
    recorder = Recorder(kwargs.pop("clock", None))
    try:
        outcome = await client.wait_for_indexing_ready(
            *args, _sleep=recorder.sleep, _random=lambda: 0.5, **kwargs
        )
    except Exception as exc:  # the test asserts on whatever was raised
        outcome = exc
    return outcome, fake, recorder.waits


async def test_new_wait_for_indexing_ready_queries_the_exact_scope(client):
    outcome, fake, _ = await wait_ready(client, [query_meta("ready")], "inv-42", "user-7")

    assert outcome.indexing_state == "ready"
    assert [(r.method, str(r.url)) for r in fake.requests] == [("POST", QUERY_URL)]
    body = fake.bodies[0]
    assert body["mode"] == "structured"
    assert body["limit"] == 1
    assert body["filters"] == {"externalId": "inv-42", "endUserId": "user-7"}


async def test_new_wait_for_indexing_ready_without_end_user_id_sends_no_such_filter(client):
    """For a session token pinned to an end user, which the API applies."""
    outcome, fake, _ = await wait_ready(client, [query_meta("ready")], "inv-42")

    assert outcome.indexing_state == "ready"
    assert fake.bodies[0]["filters"] == {"externalId": "inv-42"}


async def test_new_wait_for_indexing_ready_waits_through_preparing(client):
    outcome, fake, waits = await wait_ready(
        client,
        [query_meta("preparing"), query_meta("preparing"), query_meta("ready")],
        "inv-42",
        "user-7",
    )

    assert outcome.indexing_state == "ready"
    assert outcome.indexing_ready is True
    assert len(fake.requests) == 3
    assert waits == pytest.approx([2.0, 3.0, 4.5])


@pytest.mark.parametrize(
    "state, reason",
    [("unavailable", "unavailable"), (None, "no_state"), ("archived", "unknown_state")],
)
async def test_new_wait_for_indexing_ready_raises_at_once_on_a_state_that_cannot_become_ready(
    client, state, reason
):
    outcome, fake, _ = await wait_ready(
        client, [query_meta(state), query_meta("ready")], "inv-42", "user-7"
    )

    assert isinstance(outcome, GeminaIndexingError)
    assert outcome.reason == reason
    assert (outcome.external_id, outcome.end_user_id) == ("inv-42", "user-7")
    assert outcome.last_meta.indexing_state == (
        "unknown_default_open_api" if state == "archived" else state
    )
    assert "inv-42" in str(outcome) and "user-7" in str(outcome)
    assert len(fake.requests) == 1


async def test_new_wait_for_indexing_ready_no_state_says_how_to_scope_the_query(client):
    outcome, _, _ = await wait_ready(client, [query_meta(None)], "inv-42")

    assert outcome.reason == "no_state"
    assert outcome.end_user_id is None
    assert "end_user_id" in str(outcome)


async def test_new_wait_for_indexing_ready_timeout_names_the_scope_and_last_meta(
    client, monkeypatch
):
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)

    outcome, fake, waits = await wait_ready(
        client, [query_meta("preparing")], "inv-42", "user-7", timeout_seconds=6.0, clock=clock
    )

    assert isinstance(outcome, GeminaIndexingError)
    assert outcome.reason == "timeout"
    assert (outcome.external_id, outcome.end_user_id) == ("inv-42", "user-7")
    assert outcome.last_meta.indexing_state == "preparing"
    assert "inv-42" in str(outcome)
    assert len(fake.requests) == 2  # t=2 and t=5; the last wait is cut to the deadline
    assert waits == pytest.approx([2.0, 3.0, 1.0])


async def test_new_wait_for_indexing_ready_retries_a_blip(client):
    outcome, fake, _ = await wait_ready(
        client, [Reply(503, '{"detail": "lb blip"}'), query_meta("ready")], "inv-42", "user-7"
    )

    assert outcome.indexing_state == "ready"
    assert len(fake.requests) == 2


async def test_new_wait_for_indexing_ready_three_blips_rethrow_the_last(client):
    outcome, fake, _ = await wait_ready(
        client, [Reply(503, '{"detail": "lb blip"}')], "inv-42", "user-7"
    )

    assert isinstance(outcome, ServiceException)
    assert len(fake.requests) == 3


async def test_new_wait_for_indexing_ready_empty_external_id_sends_nothing(client):
    outcome, fake, _ = await wait_ready(client, [query_meta("ready")], "")

    assert isinstance(outcome, ValueError)
    assert fake.requests == []


# -- 12. process_document reads a failed submit as submit_document does -------


async def process_outcome(client, fake):
    serve(client, fake)
    try:
        return await client.process_document(
            PNG_BYTES, TYPES, _sleep=Recorder().sleep, _random=lambda: 0.5
        )
    except Exception as exc:  # the test asserts on whatever was raised
        return exc


async def test_regression_process_document_409_with_meta_null_raises_processing_error(client):
    """Regression: the generated ``ConflictException`` escaped for the API's
    409 envelope with ``meta: null``, where ``submit_document`` raised the
    processing error."""
    body = failed_envelope("CONFLICT_ERROR", "extraction types do not match the guide", meta=None)
    fake = FakeGeminaApi(submit=Reply(409, body))

    outcome = await process_outcome(client, fake)

    assert isinstance(outcome, GeminaProcessingError)
    assert (outcome.http_status, outcome.response_body) == (409, body)
    assert outcome.result.meta.correlation_id is None
    assert outcome.result.errors == [
        {"error_code": "CONFLICT_ERROR", "description": "extraction types do not match the guide"}
    ]
    assert isinstance(outcome.__cause__, ApiException) and outcome.__cause__.status == 409
    assert len(fake.submits) == 1
    assert fake.polled == []


async def test_regression_process_document_auth_envelope_on_submit_raises_processing_error(client):
    """Behaviour change in 0.19.0: as in ``submit_document``, a 401 envelope
    on the submit is the processing error, its status readable."""
    body = failed_envelope("UNAUTHORIZED_ERROR", "Invalid API key", meta=None)

    outcome = await process_outcome(client, FakeGeminaApi(submit=Reply(401, body)))

    assert isinstance(outcome, GeminaProcessingError)
    assert outcome.http_status == 401
    assert outcome.result.errors[0]["error_code"] == "UNAUTHORIZED_ERROR"


async def test_guard_process_document_auth_envelope_while_polling_stays_transient(client):
    """The poll keeps its mapping: an auth envelope during polling is a
    transient failure, retried, not a processing error."""
    auth = failed_envelope("UNAUTHORIZED_ERROR", "Token expired", meta=None)
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[Reply(401, auth), make_result(ResponseStatus.SUCCESS)],
    )

    outcome = await process_outcome(client, fake)

    assert outcome.status == ResponseStatus.SUCCESS
    assert fake.polled == [POLL_URL] * 2


async def test_guard_process_document_non_envelope_409_keeps_the_http_error(
    client, raised_api_errors
):
    fake = FakeGeminaApi(submit=Reply(409, '{"detail": "conflict"}'))

    outcome = await process_outcome(client, fake)

    assert isinstance(outcome, ApiException)
    assert outcome is raised_api_errors[0]
    assert outcome.status == 409


# -- 13. 0.19.0 review round 1: one deadline rule, failed bodies, saved ids ---


def request_budget(request: httpx.Request) -> float:
    """The timeout the generated client gave this request (httpx applies the
    one number to every phase: connect, read, write and pool)."""
    timeout = request.extensions["timeout"]
    assert len(set(timeout.values())) == 1, timeout
    return timeout["read"]


def serve_slow(client, fake, clock, seconds, raises=None):
    """Serve ``fake`` with every GET (or query) taking ``seconds`` on the fake
    clock; with ``raises``, the request then fails with it, as httpx does
    when the request's own timeout expires."""

    def slow(request: httpx.Request) -> httpx.Response:
        clock.advance(seconds)
        response = fake.handle(request)
        if raises is not None:
            raise raises
        return response

    client.api_client.rest_client.pool_manager = httpx.AsyncClient(
        transport=httpx.MockTransport(slow)
    )


async def test_r1_oversized_first_wait_is_cut_to_the_deadline_and_nothing_is_polled(
    client, monkeypatch
):
    """Regression: the first wait (2.0) outlived a 1-second timeout and the
    poll after it returned success at t=2."""
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)
    fake = FakeGeminaApi(polls=[make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)
    recorder = Recorder(clock)

    with pytest.raises(GeminaTimeoutError) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, timeout_seconds=1.0, _sleep=recorder.sleep, _random=lambda: 0.5
        )

    assert recorder.waits == pytest.approx([1.0])
    assert fake.polled == []
    assert excinfo.value.last_result is None


async def test_r1_oversized_first_wait_on_readiness_sends_no_query(client, monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)

    outcome, fake, waits = await wait_ready(
        client, [query_meta("ready")], "inv-42", "user-7", timeout_seconds=1.0, clock=clock
    )

    assert isinstance(outcome, GeminaIndexingError)
    assert outcome.reason == "timeout"
    assert outcome.last_meta is None
    assert waits == pytest.approx([1.0])
    assert fake.requests == []


async def test_r1_slow_poll_past_the_deadline_ends_the_wait_without_another_request(
    client, monkeypatch
):
    """A poll that outlives the deadline: its result is kept as the last one,
    and the deadline check after it raises; each poll carries the budget left."""
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)
    in_process = make_result(ResponseStatus.IN_PROCESS)
    fake = FakeGeminaApi(polls=[in_process])
    serve_slow(client, fake, clock, seconds=10.0)

    with pytest.raises(GeminaTimeoutError) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, timeout_seconds=5.0, _sleep=Recorder(clock).sleep, _random=lambda: 0.5
        )

    assert fake.polled == [POLL_URL]
    assert request_budget(fake.requests[0]) == pytest.approx(3.0)  # 5.0 - the 2.0 wait
    assert excinfo.value.last_result.model_dump() == in_process.model_dump()


async def test_r1_poll_cut_off_by_its_budget_is_the_timeout(client, monkeypatch):
    """httpx raises ``ReadTimeout`` when the request's budget runs out; the
    deadline has then passed, so the wait ends as the timeout error, not the
    httpx error."""
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)
    fake = FakeGeminaApi(polls=[make_result(ResponseStatus.SUCCESS)])
    serve_slow(client, fake, clock, seconds=3.0, raises=httpx.ReadTimeout("budget spent"))

    with pytest.raises(GeminaTimeoutError) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, timeout_seconds=5.0, _sleep=Recorder(clock).sleep, _random=lambda: 0.5
        )

    assert fake.polled == [POLL_URL]
    assert request_budget(fake.requests[0]) == pytest.approx(3.0)
    assert excinfo.value.correlation_id == CORRELATION_ID


async def test_r1_a_third_failure_at_the_deadline_is_the_timeout(client, monkeypatch):
    """After a failed attempt the deadline is checked before the failure is
    counted: two blips, then a third poll cut off at the deadline, end as the
    timeout error (chained to the httpx error), not as the third failure."""
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)
    cut_off = httpx.ReadTimeout("budget spent")
    attempts = []

    def transport(request: httpx.Request) -> httpx.Response:
        attempts.append(request)
        if len(attempts) < 3:
            raise httpx.ConnectError("blip")
        clock.advance(0.5)
        raise cut_off

    client.api_client.rest_client.pool_manager = httpx.AsyncClient(
        transport=httpx.MockTransport(transport)
    )

    with pytest.raises(GeminaTimeoutError) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, timeout_seconds=10.0, _sleep=Recorder(clock).sleep, _random=lambda: 0.5
        )

    assert len(attempts) == 3
    assert excinfo.value.__cause__ is cut_off


async def test_r1_slow_readiness_query_is_bounded_by_the_budget_left(client, monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)
    fake = FakeRetrievalApi([query_meta("preparing")])
    serve_slow(client, fake, clock, seconds=10.0)

    with pytest.raises(GeminaIndexingError) as excinfo:
        await client.wait_for_indexing_ready(
            "inv-42",
            "user-7",
            timeout_seconds=5.0,
            _sleep=Recorder(clock).sleep,
            _random=lambda: 0.5,
        )

    assert excinfo.value.reason == "timeout"
    assert excinfo.value.last_meta.indexing_state == "preparing"
    assert len(fake.requests) == 1
    assert request_budget(fake.requests[0]) == pytest.approx(3.0)


async def test_r1_first_wait_is_capped_by_the_max_interval(client):
    fake = FakeGeminaApi(polls=[make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)
    recorder = Recorder()

    await client.wait_for_processing_result(
        CORRELATION_ID,
        initial_interval_seconds=60.0,
        max_interval_seconds=5.0,
        _sleep=recorder.sleep,
        _random=lambda: 0.5,
    )

    assert recorder.waits == pytest.approx([5.0])


@pytest.mark.parametrize("status", [401, 429])
async def test_r3_poll_auth_or_rate_limit_envelope_with_meta_null_is_retried(client, status):
    envelope = failed_envelope("RATE_LIMIT_ERROR", "Slow down", meta=None)
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[Reply(status, envelope), make_result(ResponseStatus.SUCCESS)],
    )

    outcome = await process_outcome(client, fake)

    assert outcome.status == ResponseStatus.SUCCESS
    assert fake.polled == [POLL_URL] * 2


@pytest.mark.parametrize("status", [401, 429])
@pytest.mark.parametrize("helper", ["process_document", "wait_for_processing_result"])
async def test_r3_three_envelopes_with_meta_null_in_a_row_rethrow_the_generated_error(
    client, raised_api_errors, status, helper
):
    envelope = failed_envelope("UNAUTHORIZED_ERROR", "Token expired", meta=None)
    fake = FakeGeminaApi(submit=make_result(ResponseStatus.IN_PROCESS), polls=[Reply(status, envelope)])
    serve(client, fake)
    options = dict(_sleep=Recorder().sleep, _random=lambda: 0.5)

    with pytest.raises(ApiException) as excinfo:
        if helper == "process_document":
            await client.process_document(PNG_BYTES, TYPES, **options)
        else:
            await client.wait_for_processing_result(CORRELATION_ID, **options)

    assert excinfo.value is raised_api_errors[-1]
    assert (excinfo.value.status, excinfo.value.body) == (status, envelope)
    assert fake.polled == [POLL_URL] * 3


async def test_r3_poll_failed_body_the_model_cannot_read_stays_transient(client):
    unreadable = json.dumps(
        {
            "status": "failed",
            "errors": [{}],
            "meta": {"correlationId": str(CORRELATION_ID)},
            "data": {"extractions": 1},
        }
    )
    fake = FakeGeminaApi(polls=[Reply(500, unreadable), make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)

    result = await client.wait_for_processing_result(
        CORRELATION_ID, _sleep=Recorder().sleep, _random=lambda: 0.5
    )

    assert result.status == ResponseStatus.SUCCESS
    assert fake.polled == [POLL_URL] * 2


async def test_r5_readiness_query_without_meta_is_malformed(client):
    """Regression: the generated model's ``ValidationError`` escaped."""
    outcome, fake, _ = await wait_ready(client, [Reply(200, '{"items": []}')], "inv-42", "user-7")

    assert isinstance(outcome, GeminaError)
    assert not isinstance(outcome, GeminaIndexingError)
    assert str(outcome) == "Malformed server response: the retrieval query response has no meta"
    assert isinstance(outcome.__cause__, pydantic.ValidationError)
    assert len(fake.requests) == 1


_UNREADABLE_ENVELOPES = [
    '{"status":"failed","errors":[{}],"meta":null,"data":{"extractions":1}}',
    '{"status":"failed","errors":[{}],"meta":null,"data":null,"servedAt":"not-a-date"}',
]


@pytest.mark.parametrize("body", _UNREADABLE_ENVELOPES)
async def test_r6_submit_failed_envelope_the_model_cannot_read_is_malformed(client, body):
    """Regression: the first body leaked the generated decoder's ``TypeError``."""
    outcome, _ = await submit_outcome(client, Reply(409, body))

    assert_malformed(outcome, 409, body)
    assert isinstance(outcome.__cause__, pydantic.ValidationError)


@pytest.mark.parametrize("body", _UNREADABLE_ENVELOPES)
async def test_r6_process_document_failed_envelope_the_model_cannot_read_is_malformed(
    client, body
):
    fake = FakeGeminaApi(submit=Reply(409, body))

    outcome = await process_outcome(client, fake)

    assert_malformed(outcome, 409, body)
    assert isinstance(outcome.__cause__, pydantic.ValidationError)
    assert fake.polled == []


def test_r7_timeout_error_says_to_resume_with_wait_for_processing_result():
    message = str(GeminaTimeoutError(CORRELATION_ID))

    assert "wait_for_processing_result" in message
    assert str(CORRELATION_ID) in message


async def test_r8_wait_for_processing_result_rejects_a_malformed_id_before_any_request(client):
    fake = FakeGeminaApi(polls=[make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)
    recorder = Recorder()

    with pytest.raises(ValueError) as excinfo:
        await client.wait_for_processing_result(
            "not-a-uuid", _sleep=recorder.sleep, _random=lambda: 0.5
        )

    assert not isinstance(excinfo.value, pydantic.ValidationError)
    assert recorder.waits == []
    assert fake.requests == []


async def test_r8_timeout_for_a_saved_text_id_carries_a_uuid(client):
    fake = FakeGeminaApi(polls=[make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)

    with pytest.raises(GeminaTimeoutError) as excinfo:
        await client.wait_for_processing_result(
            str(CORRELATION_ID), timeout_seconds=0, _sleep=None, _random=None
        )

    assert excinfo.value.correlation_id == CORRELATION_ID
    assert isinstance(excinfo.value.correlation_id, uuid.UUID)


async def test_readiness_errors_name_the_scope_with_the_python_argument_names(client):
    outcome, _, _ = await wait_ready(client, [query_meta("unavailable")], "inv-42", "user-7")

    message = str(outcome)
    assert "external_id 'inv-42'" in message and "end_user_id 'user-7'" in message
    assert "externalId" not in message and "endUserId" not in message
    assert "will not become ready" in message


async def test_r4_process_document_keeps_polling_through_an_unknown_status(client):
    """A status this SDK doesn't know is not terminal: on the submit (with a
    correlation id) and on a poll, the wait goes on."""
    unknown = json.dumps(
        {"status": "queued_for_review", "data": None, "meta": {"correlationId": str(CORRELATION_ID)}}
    )
    fake = FakeGeminaApi(
        submit=Reply(202, unknown),
        polls=[Reply(202, unknown), make_result(ResponseStatus.SUCCESS)],
    )

    outcome = await process_outcome(client, fake)

    assert outcome.status == ResponseStatus.SUCCESS
    assert fake.polled == [POLL_URL] * 2


async def test_r4_process_document_unknown_status_without_correlation_id_is_malformed(client):
    fake = FakeGeminaApi(
        submit=Reply(202, json.dumps({"status": "queued_for_review", "data": None, "meta": {}}))
    )

    outcome = await process_outcome(client, fake)

    assert isinstance(outcome, GeminaError)
    assert str(outcome).startswith("Malformed server response")
    assert fake.polled == []


_UNREADABLE_2XX_SUBMITS = [
    "<html>gateway</html>",
    '{"status":"in_process","errors":[],"meta":{"correlationId":"%s"},'
    '"data":{"extractions":1}}' % CORRELATION_ID,
]


@pytest.mark.parametrize("body", _UNREADABLE_2XX_SUBMITS)
@pytest.mark.parametrize("source", [PNG_BYTES, UrlSource("https://example.com/a.pdf")])
async def test_process_document_2xx_submit_body_it_cannot_read_is_malformed(client, source, body):
    """``process_document`` reads its accepted submit as ``submit_document``
    does: a 2xx body that isn't a JSON object, or that the result model
    can't read, is the malformed-response error with the response, as in the
    other four SDKs (a ``JSONDecodeError`` or ``TypeError`` leaked)."""
    fake = FakeGeminaApi(submit=Reply(202, body), polls=[make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)

    with pytest.raises(GeminaError) as excinfo:
        await client.process_document(source, TYPES, _sleep=Recorder().sleep, _random=lambda: 0.5)

    assert_malformed(excinfo.value, 202, body)
    assert [request.method for request in fake.requests] == ["POST"]


@pytest.mark.parametrize("source", [PNG_BYTES, UrlSource("https://example.com/a.pdf")])
async def test_process_document_200_failed_body_without_an_errors_list_is_malformed(client, source):
    """``process_document``'s submit follows ``submit_document``'s rule 3:
    a 2xx ``failed`` body that isn't the API's envelope is malformed, not
    the processing error, in all five SDKs."""
    body = '{"status":"failed","data":null,"meta":{},"errors":["upstream unavailable"]}'
    fake = FakeGeminaApi(submit=Reply(200, body))
    serve(client, fake)

    with pytest.raises(GeminaError) as excinfo:
        await client.process_document(source, TYPES, _sleep=Recorder().sleep, _random=lambda: 0.5)

    assert_malformed(excinfo.value, 200, body)


@pytest.mark.parametrize("source", [PNG_BYTES, UrlSource("https://example.com/a.pdf")])
async def test_process_document_200_failed_envelope_is_the_processing_error_with_its_response(
    client, source
):
    body = (
        '{"status":"failed","data":null,"meta":{},'
        '"errors":[{"error_code":"PROCESSING_ERROR","description":"unreadable"}]}'
    )
    fake = FakeGeminaApi(submit=Reply(200, body))
    serve(client, fake)

    with pytest.raises(GeminaProcessingError) as excinfo:
        await client.process_document(source, TYPES, _sleep=Recorder().sleep, _random=lambda: 0.5)

    assert (excinfo.value.http_status, excinfo.value.response_body) == (200, body)
    assert excinfo.value.__cause__ is None
    assert [request.method for request in fake.requests] == ["POST"]


# -- 14. 0.19.0 review round 2: the lookup 404, a null query body, one deadline --

#: The API's answer to a poll for a correlation that is missing or not the
#: caller's (wrong id, wrong API key), as production sends it.
LOOKUP_404 = json.dumps(
    {
        "status": "failed",
        "meta": {"externalId": None, "correlationId": str(CORRELATION_ID), "userId": None},
        "data": None,
        "errors": [
            {
                "error_code": "CORRELATION_NOT_FOUND_ERROR",
                "description": "Unable to locate the requested correlation.",
            }
        ],
        "servedAt": "2026-12-02T10:00:00.000000",
        "servedAtTimestamp": 1796205600.0,
    }
)


def assert_lookup_404(outcome, raised_api_errors):
    """The generated call's own 404, unconverted: not the processing error."""
    assert isinstance(outcome, ApiException)
    assert outcome is raised_api_errors[-1]
    assert (outcome.status, outcome.body) == (404, LOOKUP_404)


async def test_review2_wait_for_processing_result_lookup_404_is_the_native_error_at_once(
    client, raised_api_errors
):
    """Regression: the envelope's non-null ``meta`` made it the processing
    error, as if the document had failed."""
    fake = FakeGeminaApi(polls=[Reply(404, LOOKUP_404), make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)

    with pytest.raises(ApiException) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, _sleep=Recorder().sleep, _random=lambda: 0.5
        )

    assert_lookup_404(excinfo.value, raised_api_errors)
    assert fake.polled == [POLL_URL]


async def test_review2_process_document_lookup_404_on_the_first_poll_is_the_native_error(
    client, raised_api_errors
):
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[Reply(404, LOOKUP_404), make_result(ResponseStatus.SUCCESS)],
    )

    outcome = await process_outcome(client, fake)

    assert_lookup_404(outcome, raised_api_errors)
    assert len(fake.submits) == 1
    assert fake.polled == [POLL_URL]


async def test_review2_lookup_404_after_the_deadline_is_not_the_timeout(
    client, raised_api_errors, monkeypatch
):
    clock = FakeClock()
    monkeypatch.setattr(helpers, "_monotonic", clock.monotonic)
    fake = FakeGeminaApi(polls=[Reply(404, LOOKUP_404)])
    serve_slow(client, fake, clock, seconds=10.0)

    with pytest.raises(ApiException) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, timeout_seconds=5.0, _sleep=Recorder(clock).sleep, _random=lambda: 0.5
        )

    assert_lookup_404(excinfo.value, raised_api_errors)


async def test_review2_guard_a_404_failed_result_stays_the_processing_error(client):
    """A cached processing failure is replayed with its own mapped status,
    which can be 404: a real failed result, not a lookup failure."""
    body = failed_envelope("DOCUMENT_NOT_FOUND_ERROR", "The document was purged", meta={
        "correlationId": str(CORRELATION_ID)
    })
    fake = FakeGeminaApi(polls=[Reply(404, body)])
    serve(client, fake)

    with pytest.raises(GeminaProcessingError) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, _sleep=Recorder().sleep, _random=lambda: 0.5
        )

    assert excinfo.value.result.errors[0]["error_code"] == "DOCUMENT_NOT_FOUND_ERROR"
    assert fake.polled == [POLL_URL]


async def test_review2_guard_a_404_without_the_envelope_stays_transient(client):
    """A 404 from a proxy, say: retried as before."""
    fake = FakeGeminaApi(polls=[Reply(404, "Not Found"), make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)

    result = await client.wait_for_processing_result(
        CORRELATION_ID, _sleep=Recorder().sleep, _random=lambda: 0.5
    )

    assert result.status == ResponseStatus.SUCCESS
    assert fake.polled == [POLL_URL] * 2


async def test_review2_readiness_query_answering_json_null_is_malformed(client):
    """Regression: ``None.meta`` leaked an ``AttributeError``."""
    outcome, fake, _ = await wait_ready(client, [Reply(200, "null")], "inv-42", "user-7")

    assert isinstance(outcome, GeminaError)
    assert not isinstance(outcome, GeminaIndexingError)
    assert str(outcome) == "Malformed server response: the retrieval query response has no meta"
    assert len(fake.requests) == 1


async def trickling_server(final_body: bytes, chunks: int, every: float):
    """A real HTTP server that answers every request with 200 headers at once,
    then one space every ``every`` seconds, ``chunks`` times, then
    ``final_body``. httpx's read timeout restarts with each chunk, so the
    request's own timeout never fires. Returns the server, its handlers and
    the number of spaces sent so far (a one-item list)."""
    handlers: List[asyncio.Task] = []
    sent = [0]

    async def answer(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        handlers.append(asyncio.current_task())
        try:
            await reader.readuntil(b"\r\n\r\n")
            writer.write(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                b"Transfer-Encoding: chunked\r\n\r\n"
            )
            for _ in range(chunks):
                writer.write(b"1\r\n \r\n")
                await writer.drain()
                sent[0] += 1
                await asyncio.sleep(every)
            writer.write(b"%x\r\n%s\r\n0\r\n\r\n" % (len(final_body), final_body))
            await writer.drain()
        except ConnectionError:
            pass  # the client hung up, as the wait does at its deadline
        finally:
            writer.close()

    server = await asyncio.start_server(answer, "127.0.0.1", 0)
    return server, handlers, sent


@pytest.mark.parametrize("helper", ["wait_for_indexing_ready", "wait_for_processing_result"])
async def test_review2_a_trickling_response_ends_the_wait_at_the_deadline(helper):
    """Regression: with a 300 ms deadline and a chunk every 20 ms, the wait
    returned the response's result two seconds later. The real clock:
    nothing is patched. (The deadline leaves room for the first request to
    connect, so the trickle is under way when it passes.)"""
    if helper == "wait_for_indexing_ready":
        final = json.dumps({"items": [], "meta": query_meta("ready")})
    else:
        final = make_result(ResponseStatus.SUCCESS).to_json()
    server, handlers, sent = await trickling_server(final.encode(), chunks=100, every=0.02)
    port = server.sockets[0].getsockname()[1]
    client = GeminaClient("test-api-key", base_url=f"http://127.0.0.1:{port}")
    options = dict(timeout_seconds=0.3, _sleep=Recorder().sleep, _random=lambda: 0.5)
    started = asyncio.get_running_loop().time()
    try:
        if helper == "wait_for_indexing_ready":
            with pytest.raises(GeminaIndexingError) as excinfo:
                await client.wait_for_indexing_ready("inv-42", "user-7", **options)
            assert excinfo.value.reason == "timeout"
            assert excinfo.value.last_meta is None
        else:
            with pytest.raises(GeminaTimeoutError) as excinfo:
                await client.wait_for_processing_result(CORRELATION_ID, **options)
            assert excinfo.value.last_result is None
        elapsed = asyncio.get_running_loop().time() - started
    finally:
        await client.close()
        for handler in handlers:
            handler.cancel()
        await asyncio.gather(*handlers, return_exceptions=True)
        server.close()
        await server.wait_closed()

    assert isinstance(excinfo.value.__cause__, asyncio.TimeoutError)
    assert 0.3 <= elapsed < 1.5  # unbounded, it runs past 2 s
    assert len(handlers) == 1
    assert 2 <= sent[0] < 100  # it was trickling, and stopped short of the body


# -- 15. 0.19.0 review round 3: the poll's 403 for a rejected API key --------


def credential_403(error_code: str, description: str) -> str:
    """The API's answer to a poll whose API key it rejects, as production
    sends it: ``meta`` is built from the exception's detail (the key
    fingerprint, stripped in production), so it is an object of nulls."""
    return json.dumps(
        {
            "servedAt": "2026-12-02T10:00:00.000000",
            "servedAtTimestamp": 1796205600.0,
            "createdAt": None,
            "createdAtTimestamp": None,
            "status": "failed",
            "meta": {"externalId": None, "correlationId": None, "userId": None},
            "data": None,
            "errors": [{"error_code": error_code, "description": description}],
        }
    )


REVOKED_KEY_403 = credential_403(
    "ACCESS_DENIED_ERROR",
    "Access Denied: API Key has been revoked or expired. "
    "Create a key at https://console.gemina.co/api-keys",
)
IP_NOT_ALLOWED_403 = credential_403(
    "IP_NOT_ALLOWED",
    "IP Not Allowed: Access Denied: source IP not in this API key's IP allowlist. "
    "Add the IP to the allowlist or disable it. Manage keys at https://console.gemina.co/api-keys",
)


@pytest.mark.parametrize("body", [REVOKED_KEY_403, IP_NOT_ALLOWED_403], ids=["revoked", "ip"])
async def test_review3_wait_for_processing_result_rejected_key_is_the_native_error_at_once(
    client, raised_api_errors, body
):
    """Regression: the envelope's meta of nulls made it the processing error,
    as if the document had failed."""
    fake = FakeGeminaApi(polls=[Reply(403, body), make_result(ResponseStatus.SUCCESS)])
    serve(client, fake)

    with pytest.raises(ApiException) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, _sleep=Recorder().sleep, _random=lambda: 0.5
        )

    assert excinfo.value is raised_api_errors[-1]
    assert (excinfo.value.status, excinfo.value.body) == (403, body)
    assert fake.polled == [POLL_URL]


async def test_review3_process_document_rejected_key_on_the_first_poll_is_the_native_error(
    client, raised_api_errors
):
    fake = FakeGeminaApi(
        submit=make_result(ResponseStatus.IN_PROCESS),
        polls=[Reply(403, REVOKED_KEY_403), make_result(ResponseStatus.SUCCESS)],
    )

    outcome = await process_outcome(client, fake)

    assert isinstance(outcome, ApiException)
    assert outcome is raised_api_errors[-1]
    assert (outcome.status, outcome.body) == (403, REVOKED_KEY_403)
    assert len(fake.submits) == 1
    assert fake.polled == [POLL_URL]


async def test_review3_guard_a_403_failed_result_under_another_code_stays_the_processing_error(
    client,
):
    body = failed_envelope("EXTRACTION_ERROR", "The model refused the page", meta={
        "correlationId": str(CORRELATION_ID)
    })
    fake = FakeGeminaApi(polls=[Reply(403, body)])
    serve(client, fake)

    with pytest.raises(GeminaProcessingError) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, _sleep=Recorder().sleep, _random=lambda: 0.5
        )

    assert excinfo.value.result.errors[0]["error_code"] == "EXTRACTION_ERROR"
    assert fake.polled == [POLL_URL]


async def test_review3_guard_a_403_without_the_envelope_stays_transient(client, raised_api_errors):
    """A 403 page from a proxy, say: retried, and the third rethrown unchanged."""
    fake = FakeGeminaApi(polls=[Reply(403, "<html>Forbidden</html>")])
    serve(client, fake)

    with pytest.raises(ApiException) as excinfo:
        await client.wait_for_processing_result(
            CORRELATION_ID, _sleep=Recorder().sleep, _random=lambda: 0.5
        )

    assert excinfo.value is raised_api_errors[-1]
    assert excinfo.value.status == 403
    assert fake.polled == [POLL_URL] * 3
