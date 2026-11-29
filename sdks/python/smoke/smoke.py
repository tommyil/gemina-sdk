"""Live smoke test: hit GET /v1/retrieval/status with the real client.

Usage:
    GEMINA_BASE_URL=https://api.gemina.co GEMINA_API_KEY=... python smoke/smoke.py

Exits non-zero on any failure.
"""

import asyncio
import hashlib
import os
import sys
from pathlib import Path

from gemina import (
    DocumentProcessingResultOutDTO,
    ExtractionTypeModel,
    GeminaClient,
    ModelType,
    UploadExtractionTypeEnum,
    UrlSource,
    __version__,
)

# The backend's versioned invoice sample: checked in once at the repo root for
# the file scenarios, and served at SAMPLE_URL for the URL scenario.
SAMPLE_FILE = Path(__file__).resolve().parents[3] / "testdata" / "sample-invoice-1.png"
SAMPLE_SHA256 = "bc4e5b26c350c31d2c1891964205b820e2131a9ed5ad44f28b2ef936953e1dc9"
SAMPLE_URL = "https://api.gemina.co/api/v1/users/tutorial-samples/invoice/2/sample-invoice-1.png"
SAMPLE_CONTENT_TYPE = "image/png"


class SmokeFailure(Exception):
    """An assertion of this smoke did not hold."""


def _check(condition: bool, message: str) -> None:
    if not condition:
        raise SmokeFailure(message)


async def main() -> int:
    api_key = os.environ.get("GEMINA_API_KEY")
    base_url = os.environ.get("GEMINA_BASE_URL", "https://api.gemina.co")
    if not api_key:
        print("FAIL: GEMINA_API_KEY environment variable is not set", file=sys.stderr)
        return 2

    print(f"gemina-sdk-python/{__version__} -> {base_url}")
    try:
        async with GeminaClient(api_key, base_url=base_url) as client:
            status = await client.retrieval.retrieval_status()
            history = await client.chat.list_chat_sessions(limit=2)

            print(f"typed result: {status!r}")
            print(f"indexedDocuments={status.indexed_documents}")
            _check(status.indexed_documents is not None, "indexedDocuments missing from response")
            print(f"chatHistory count={history.count} sessions={len(history.sessions)}")
            _check(isinstance(history.count, int), "chat history count missing from response")

            # Opt-in, paid scenarios: each UPLOADS a document and spends
            # credits, so it must never run against production by accident.
            # Enable them explicitly against a staging key that has credits
            # (set a flag to 1; tools/smoke.py lists them). They run inside
            # the context manager so the client is still open.
            for flag, name, scenario in _SCENARIOS:
                if os.environ.get(flag) == "1":
                    await scenario(client)
                    print(f"scenario {name}: OK")
    except SmokeFailure as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 1
    except Exception as exc:  # noqa: BLE001 - smoke test reports anything
        print(f"FAIL: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1

    print("OK")
    return 0


def _verified_sample() -> Path:
    """The sample's path, after checking its bytes against the recorded digest."""
    digest = hashlib.sha256(SAMPLE_FILE.read_bytes()).hexdigest()
    _check(digest == SAMPLE_SHA256, f"{SAMPLE_FILE} sha256 is {digest}, expected {SAMPLE_SHA256}")
    return SAMPLE_FILE


def _check_content_type(result: DocumentProcessingResultOutDTO) -> None:
    content_type = result.meta.content_type if result.meta else None
    _check(
        content_type == SAMPLE_CONTENT_TYPE,
        f"meta.contentType is {content_type!r}, expected {SAMPLE_CONTENT_TYPE!r}",
    )


def _check_extraction_types(
    result: DocumentProcessingResultOutDTO, expected: list[ExtractionTypeModel]
) -> None:
    """Every requested type must be named on the result: a terminal status
    alone would also pass if the server had kept only one of them."""
    extractions = result.data.extractions if result.data and result.data.extractions else []
    got = [extraction.meta.extraction_type for extraction in extractions]
    for extraction_type in expected:
        _check(extraction_type in got, f"result has no {extraction_type.value} extraction (got {got})")


async def _add_on_scenario(client: GeminaClient) -> None:
    """Upload a document, then add a second extraction type to it with the
    add_extractions_and_wait helper — no re-upload — and assert the round trip
    lands on the same document."""
    print("add-on: uploading the sample invoice (ocr, praetorian) ...")
    uploaded = await client.process_document(
        _verified_sample(),
        [UploadExtractionTypeEnum.OCR],
        model_type=ModelType.PRAETORIAN,
    )
    _check_content_type(uploaded)
    document_id = uploaded.meta.document_id if uploaded.meta else None
    _check(document_id is not None, "upload result carried no documentId")
    print(f"add-on: uploaded documentId={document_id} status={uploaded.status}")

    print("add-on: add_extractions_and_wait([invoice_headers]) ...")
    result = await client.add_extractions_and_wait(
        document_id,
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
    )
    _check(
        result.meta is not None and result.meta.document_id == document_id,
        "add-on result is for a different document",
    )
    n = len(result.data.extractions) if result.data and result.data.extractions else 0
    print(f"add-on: terminal status={result.status}, extractions on document={n}")
    _check(n >= 2, "expected at least 2 extractions after the add-on")


async def _two_types_scenario(client: GeminaClient) -> None:
    """One file, two extraction types: each must reach the server as its own value."""
    print("two-types: uploading the sample invoice (invoice_headers, invoice_line_items) ...")
    result = await client.process_document(
        _verified_sample(),
        [UploadExtractionTypeEnum.INVOICE_HEADERS, UploadExtractionTypeEnum.INVOICE_LINE_ITEMS],
    )
    print(f"two-types: documentId={result.meta.document_id if result.meta else None} status={result.status}")
    _check_content_type(result)
    _check_extraction_types(
        result, [ExtractionTypeModel.INVOICE_HEADERS, ExtractionTypeModel.INVOICE_LINE_ITEMS]
    )


async def _url_upload_scenario(client: GeminaClient) -> None:
    print(f"url-upload: submitting {SAMPLE_URL} (invoice_headers) ...")
    result = await client.process_document(
        UrlSource(SAMPLE_URL),
        [UploadExtractionTypeEnum.INVOICE_HEADERS],
    )
    print(f"url-upload: documentId={result.meta.document_id if result.meta else None} status={result.status}")
    _check_content_type(result)
    _check_extraction_types(result, [ExtractionTypeModel.INVOICE_HEADERS])


_SCENARIOS = (
    ("GEMINA_SMOKE_ADD_ON", "add-on", _add_on_scenario),
    ("GEMINA_SMOKE_TWO_TYPES", "two-types", _two_types_scenario),
    ("GEMINA_SMOKE_URL_UPLOAD", "url-upload", _url_upload_scenario),
)


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
