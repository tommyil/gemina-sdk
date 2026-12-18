"""A scripted HTTP transport for tests that send and read through the whole
generated stack: nothing reaches the network."""

from __future__ import annotations

from typing import List

import httpx

from gemina import GeminaClient


def answer_with(client: GeminaClient, bodies: List[str], sent: List[httpx.Request]) -> None:
    """Replaces ``client``'s pooled ``AsyncClient`` with one whose transport
    records each request in ``sent`` and answers 200 with the next JSON body.
    A request beyond the scripted bodies is recorded too, and fails the test
    with an error that names it."""
    queue = list(bodies)
    scripted = len(queue)

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        if not queue:
            raise AssertionError(
                f"unexpected request {request.method} {request.url.path}: "
                f"all {scripted} scripted replies were already used"
            )
        return httpx.Response(200, content=queue.pop(0), headers={"Content-Type": "application/json"})

    client.api_client.rest_client.pool_manager = httpx.AsyncClient(transport=httpx.MockTransport(handle))
