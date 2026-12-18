"""What spec 1.19.0 changed for callers: ``answerFormat`` on the chat query,
on its answer and on each transcript message.

Sent and read through a ``GeminaClient`` whose pooled ``AsyncClient`` is an
``httpx.MockTransport``, so the tests assert on the requests that would go on
the network. No network is touched. The ids and the text are made up.
"""

from __future__ import annotations

import copy
import json
import uuid
from typing import Any, Dict, List

import httpx

from gemina import ChatQueryInDTO, GeminaClient

BASE_URL = "http://localhost:1"
SESSION_ID = "5b0c7d1e-3f2a-4c69-9d18-7a6e4b2c1f03"

# A ChatQueryOutDTO body with every property, answered in markdown.
MARKDOWN_ANSWER: Dict[str, Any] = {
    "createdAt": None,
    "createdAtTimestamp": None,
    "servedAt": "2026-12-18T07:40:12.305118",
    "servedAtTimestamp": 1797579612.305118,
    "answer": "| Vendor | Total |\n| --- | --- |\n| Northwind Paper | 1,240.00 |",
    "answerFormat": "markdown",
    "confident": True,
    "citations": ["7f3a2b10-5c4d-4e6f-8a9b-0c1d2e3f4a5b"],
    "intent": "aggregation",
    "sessionId": SESSION_ID,
}


def _message(role: str, content: str, turn_index: int) -> Dict[str, Any]:
    """One transcript message with every property but ``answerFormat``."""
    assistant = role == "assistant"
    return {
        "createdAt": "2026-12-18T07:40:12.301907",
        "createdAtTimestamp": 1797579612.301907,
        "role": role,
        "content": content,
        "turnIndex": turn_index,
        "confident": True if assistant else None,
        "citations": [] if assistant else None,
        "intent": "aggregation" if assistant else None,
    }


# A ChatTranscriptOutDTO body: a user message, a markdown answer, a plain
# answer, and an answer stored before API 1.19.0, which has no key.
TRANSCRIPT: Dict[str, Any] = {
    "createdAt": None,
    "createdAtTimestamp": None,
    "servedAt": "2026-12-18T07:41:03.118204",
    "servedAtTimestamp": 1797579663.118204,
    "session": {
        "createdAt": "2026-12-18T07:39:58.120044",
        "createdAtTimestamp": 1797579598.120044,
        "id": SESSION_ID,
        "title": "Spend by vendor",
        "endUserId": None,
        "turnCount": 3,
        "lastActivityAt": "2026-12-18T07:40:12.301907",
        "resumable": True,
        "purgeAt": "2027-03-18T07:39:58.120044",
        "purgedAt": None,
        "purgeReason": None,
    },
    "count": 4,
    "messages": [
        {**_message("user", "Total by vendor?", 0), "answerFormat": None},
        {**_message("assistant", "**Northwind Paper**: 1,240.00", 0), "answerFormat": "markdown"},
        {**_message("assistant", "Item A*B_2 costs 12.50", 1), "answerFormat": "plain"},
        _message("assistant", "Two invoices.", 2),
    ],
}


def _answer(**changes: Any) -> Dict[str, Any]:
    return {**copy.deepcopy(MARKDOWN_ANSWER), **changes}


def _client_answering(bodies: List[Dict[str, Any]], sent: List[httpx.Request]) -> GeminaClient:
    """An API-key client whose transport records each request and answers 200
    with the next JSON body."""
    queue = [json.dumps(body) for body in bodies]

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        return httpx.Response(200, content=queue.pop(0), headers={"Content-Type": "application/json"})

    client = GeminaClient("test-api-key", base_url=BASE_URL)
    client.api_client.rest_client.pool_manager = httpx.AsyncClient(transport=httpx.MockTransport(handle))
    return client


def _sent_json(request: httpx.Request) -> Dict[str, Any]:
    return json.loads(request.content)


async def test_a_query_that_asks_for_markdown_sends_answer_format_and_the_answer_says_its_format():
    sent: List[httpx.Request] = []
    client = _client_answering([MARKDOWN_ANSWER], sent)

    reply = await client.chat.chat_query(ChatQueryInDTO(message="Total by vendor?", answer_format="markdown"))

    assert len(sent) == 1
    assert sent[0].method == "POST"
    assert sent[0].url.path == "/api/v1/chat/query"
    assert sent[0].headers["X-API-Key"] == "test-api-key"
    assert _sent_json(sent[0]) == {"message": "Total by vendor?", "answerFormat": "markdown"}
    assert reply.answer_format == "markdown"
    assert reply.answer == MARKDOWN_ANSWER["answer"]
    assert reply.session_id == uuid.UUID(SESSION_ID)


async def test_a_query_built_without_answer_format_sends_plain():
    sent: List[httpx.Request] = []
    client = _client_answering([_answer(answerFormat="plain")], sent)

    query = ChatQueryInDTO(message="Total by vendor?")
    reply = await client.chat.chat_query(query)

    # The model holds the spec's default and serializes it like a value the
    # caller set: every chat query carries the key, so the API must know it
    # (1.19.0 or later).
    assert "answer_format" not in query.model_fields_set
    assert _sent_json(sent[0]) == {"message": "Total by vendor?", "answerFormat": "plain"}
    assert reply.answer_format == "plain"


async def test_the_answer_format_is_read_as_the_string_sent_and_as_plain_without_the_key():
    older = _answer()
    del older["answerFormat"]  # an API older than 1.19.0
    sent: List[httpx.Request] = []
    client = _client_answering([_answer(answerFormat="html"), older], sent)

    later = await client.chat.chat_query(ChatQueryInDTO(message="Total by vendor?"))
    without_key = await client.chat.chat_query(ChatQueryInDTO(message="Total by vendor?"))

    assert len(sent) == 2
    # A plain string on purpose: not an enum, so a value added later is kept.
    assert later.answer_format == "html"
    assert later.answer == MARKDOWN_ANSWER["answer"]
    # The generated reader fills in the spec's default.
    assert without_key.answer_format == "plain"
    assert without_key.answer == MARKDOWN_ANSWER["answer"]


async def test_a_transcript_reads_each_message_format_markdown_plain_null_and_a_missing_key():
    sent: List[httpx.Request] = []
    client = _client_answering([TRANSCRIPT], sent)

    transcript = await client.chat.get_chat_session(SESSION_ID)

    assert sent[0].method == "GET"
    assert sent[0].url.path == f"/api/v1/chat/sessions/{SESSION_ID}"
    assert [(msg.role, msg.turn_index, msg.answer_format) for msg in transcript.messages] == [
        ("user", 0, None),
        ("assistant", 0, "markdown"),
        ("assistant", 1, "plain"),
        ("assistant", 2, None),
    ]
    assert transcript.messages[2].content == "Item A*B_2 costs 12.50"
    assert transcript.count == 4


async def test_the_conversation_helper_does_not_set_answer_format_so_its_turns_send_plain():
    sent: List[httpx.Request] = []
    plain = _answer(answer="Northwind Paper: 1,240.00", answerFormat="plain")
    client = _client_answering([plain, plain], sent)
    chat = client.conversation(end_user_id="eu-1")

    first = await chat.send("Total by vendor?")
    await chat.send("And the largest invoice?")

    assert [(request.method, request.url.path) for request in sent] == [("POST", "/api/v1/chat/query")] * 2
    # The helper passes the session id on every turn, so the first turn sends
    # it as null.
    assert _sent_json(sent[0]) == {
        "message": "Total by vendor?",
        "endUserId": "eu-1",
        "sessionId": None,
        "answerFormat": "plain",
    }
    assert _sent_json(sent[1]) == {
        "message": "And the largest invoice?",
        "endUserId": "eu-1",
        "sessionId": SESSION_ID,
        "answerFormat": "plain",
    }
    assert first.answer_format == "plain"
    assert chat.session_id == uuid.UUID(SESSION_ID)
