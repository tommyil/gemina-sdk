# Hand-written helper layer — cross-language contract

Every language package ships the same thin, hand-written convenience layer on
top of its generated client. It is the ONLY hand-written code in `sdks/`
(everything else regenerates), it lives OUTSIDE the wiped generated directory,
and it must behave identically across languages. This document is the source
of truth; per-language deviations must be idiomatic-only (naming case,
async style), never semantic.

## 1. `GeminaClient` facade

Constructor: `(apiKey, baseUrl = "https://api.gemina.co", options?)`.

- Builds the generated `Configuration` with the `APIKeyHeader` security scheme
  (header `X-API-Key`) and sets user-agent `gemina-sdk-<lang>/<package-version>`
  where the platform allows a UA (all server-side languages; TS skips it —
  browsers forbid it).
- Exposes the generated API groups as lazily-constructed accessors:
  `documents`, `retrieval`, `chat`, `templates`, `files`, `fileTag`,
  `sessions`, `subscriptions`, `billing`, `webhooks` (idiomatic casing per
  language). These are the escape hatch — full generated surface, zero
  wrapping.
- The `webhooks` routes need the account-login JWT, the token the console
  signs in with. Build the client with the session-token factory
  (`withSessionToken` in TypeScript, Java and PHP, `with_session_token` in
  Python, `WithSessionToken` in C#), passing that JWT: the factory only sets
  the `Authorization: Bearer` header, whatever token it is given. An API key
  is refused. So is the retrieval session token that `POST /v1/sessions/token`
  mints: it is a different credential, and passing it through the same
  factory does not give it access to the `webhooks` group.
- Exposes `processDocument(...)` / `process_document(...)`,
  `submitDocument(...)` / `submit_document(...)`,
  `waitForProcessingResult(...)` / `wait_for_processing_result(...)` (§2)
  and `waitForIndexingReady(...)` / `wait_for_indexing_ready(...)` (§2b).
- **PHP only:** `sendRaw(RequestInterface $request): ResponseInterface` sends
  a request built by a generated `...Request()` method and returns the
  response exactly as sent, whatever its status. It uses the facade's own
  Guzzle client, the send options a generated call adds (debug stream, client
  certificate and key, from the generated `Configuration`),
  `http_errors => false` and `allow_redirects => false`, so a 3xx is returned
  rather than followed; a transfer error with no response raises the
  generated `ApiException`. It exists because the PHP models can't return a
  body unchanged (`{}` reads back as `[]`) and the facade's Guzzle client is
  private. The other four SDKs expose raw responses natively.
- Session-token auth variant: a static/named constructor
  `GeminaClient.withSessionToken(token, baseUrl?)` configuring the
  `OAuth2PasswordBearer` bearer scheme instead of the API key (used by
  browser/session contexts; primarily TS).

## 2. `processDocument` — the headline one-call flow

Submit a document via the ASYNC endpoints, poll until terminal, return the
typed result.

Signature (idiomatic per language):

```
processDocument(source, extractionTypes, options?) -> DocumentProcessingResultOutDTO
```

- `source`: either a file (path / bytes / stream / File — per language idiom)
  or a URL reference (explicit wrapper or named option, e.g.
  `{ url: "https://..." }` / `DocumentSource.fromUrl(...)`). Files submit via
  `POST /v1/documents/requests` (multipart, `create_document_processing_request`);
  URLs via `POST /v1/documents/requests/web`
  (`create_web_document_processing_request`).
- `extractionTypes`: required, non-empty list of `UploadExtractionTypeEnum` --
  the upload endpoints' own enum. It omits `filetag`, which those endpoints
  reject; FileTag is reached through the `fileTag` group instead. (Response
  models keep the wider `ExtractionTypeModel`.)
- `options` (all optional, mirror the endpoint form fields): `externalId`,
  `templateId`, `modelType`, `thinking`, `evaluation`, `correction`,
  `includeCoordinates`, `endUserId`, plus polling knobs below.

### Polling algorithm (identical everywhere)

1. Submit → 202 + `DocumentProcessingResultOutDTO`; read
   `meta.correlationId`. If the submit response is already terminal
   (`success`, `partial`, `empty`, `failed`), skip to step 4. Any other
   status, an unknown one included, is non-terminal: without a
   `correlationId` raise the language's `GeminaError` (malformed server
   response).
2. Wait `interval`, starting at `initialIntervalSeconds` (default **2.0**),
   growing ×**1.5** per attempt, capped at `maxIntervalSeconds` (default
   **15.0**, the first wait included), each wait multiplied by a random
   jitter factor in **[0.8, 1.2]** and cut to the time left before the
   deadline.
3. `GET /v1/documents/results/{correlationId}`
   (`get_document_processing_result_by_correlation_id`). HTTP 202 and 200
   both carry the result body (declared in the spec). Any status but the
   four terminal ones (`pending`, `in_process`, or one the SDK doesn't
   know) → repeat from 2. Overall deadline `timeoutSeconds` (default
   **300**) reached → throw `GeminaTimeoutError` carrying `correlationId`
   and the last seen result (callers resume with
   `waitForProcessingResult`). No request starts after the deadline (see
   "One wait schedule").

   **Transient poll failures are retried** (the document is already
   submitted; a load-balancer blip must not orphan it): an HTTP-level
   error from the poll call whose body is NOT a terminal `failed` result
   (see step 4a) — connection errors, 5xx with non-result bodies —
   counts as a failed attempt but the loop continues (same backoff,
   same overall deadline). After **3 consecutive** such failures,
   rethrow the last error unchanged. Any successful poll resets the
   counter. Submit errors are NOT retried (nothing was accepted yet) —
   they pass through unwrapped. **Two poll errors are final, not
   transient**, each the API's failed envelope recognised by its HTTP
   status and an `error_code` in its `errors`:
   - the lookup 404, `CORRELATION_NOT_FOUND_ERROR`: a correlation that is
     missing or not the caller's (a wrong id or API key). The first such
     404 ends the result wait. The API reads the correlation from the
     primary database, where an accepted one exists before the submit
     returns, so the wait isn't waiting for it to appear; the same 404 also
     answers a correlation another caller owns, which a later GET could
     reach if a credential provider handed it that owner's key, and the
     wait doesn't poll on for that either;
   - the API key's rejection, 403 with `ACCESS_DENIED_ERROR` (a revoked,
     unknown or console key, a disabled or unverified account) or
     `IP_NOT_ALLOWED` (a source IP outside the key's allowlist). The first
     such 403 ends the result wait, also when a credential provider is
     configured (TypeScript calls its API key provider on every GET, so a
     provider could hand a later poll another key): the wait doesn't poll
     on in the hope that the key or the IP changes.
   Both are final by that policy, not retried errors.
   Each leaves the wait at once as the native HTTP error, unchanged, before
   the deadline check. Both envelopes carry a `meta` object (the lookup's
   with the id, the 403's all nulls: the API builds it from the
   exception's detail), so they are recognised before step 4a. The same
   status under another code keeps its reading: a replayed processing
   failure the API maps to 404 or 403 is the processing error (4a), and a
   404 or 403 without the envelope is transient. The shared loop takes this
   as a "final failure" predicate; only the result poll passes one (the
   readiness query's 403 stays a retried failure, §2b). C#'s one-shot
   `GetProcessingResultAsync` shares the reader and throws the same
   `ApiException`.
4. Terminal handling:
   - `success`, `partial`, `empty` → **return** the result (callers check
     `status`; `partial`/`empty` still carry usable data/meta).
   - `failed` → throw `GeminaProcessingError` carrying the full result
     (its `errors` list has the details).

   4a. **`failed` usually arrives as HTTP 500** whose body IS the
   `DocumentProcessingResultOutDTO` (live-verified): when the generated
   client throws on a poll response, read the error body as the result
   model; `status = failed` with `meta` a JSON object →
   `GeminaProcessingError` carrying it. Everything else keeps the original
   transport error, subject to the transient-poll-retry rule above: a body
   that isn't JSON, isn't `failed`, or that the result model can't read
   (each SDK catches its model's own errors, nothing wider), and the API's
   failed envelope with `meta: null` (a 401 or 429 while polling), which
   must stay transient. Python, C# and Java get the `meta` rule from their
   model, which requires `meta`; TypeScript and PHP check it. Handle
   `failed`-in-200-body too (defensive). The submit reads its response
   with `submitDocument`'s rule 1 instead (below).

### Error types (hand-written, exported)

- `GeminaError` — base.
- `GeminaProcessingError(result)` — terminal `failed`. The result's `errors`
  list (each entry's `error_code` and `description`) and
  `meta.correlationId` are read through it, so a caller can tell a
  `CONFLICT_ERROR` 409 from a 500 that carries the same id.
- `GeminaTimeoutError(correlationId, lastResult?)` — deadline exceeded.
- Transport/HTTP errors from the generated client pass through unwrapped.

Every `GeminaError` also has two accessors for the HTTP response it was
raised for: `httpStatus` and `responseBody` (Python `http_status` and
`response_body`, C# `HttpStatus` and `ResponseBody`, Java and PHP
`getHttpStatus()` and `getResponseBody()`). The body is the text exactly as
received. `submitDocument` sets them on the processing and malformed-response
errors it raises from a response it read, and `processDocument` on the
processing error for a failed envelope its submit received (rule 1 of
`submitDocument`, below). They are empty (null, `None`, `undefined`)
everywhere else: on the poll's errors, on `processDocument`'s other errors,
and when an injected override returned only a result, with no response to
read. Python's body is the text decoded as UTF-8, with replacement
characters for a body that isn't. For a non-2xx, Python and C# also chain the
HTTP error: Python the generated `ApiException` as `__cause__`, C# the
`ApiException` the generated client builds for the response (status, body
and headers) as `InnerException`, on both submit routes. Java
(`getCause()`) and PHP (`getPrevious()`) chain it too, from both helpers;
TypeScript doesn't chain.

### Testability requirement

The polling wait must be injectable (a sleep function / scheduler / clock
parameter with a production default) so unit tests can assert the backoff
schedule without real waiting.

### One wait schedule

Every helper that waits runs the same loop (steps 2 and 3 above). Each SDK
keeps it in one private function that takes the attempt and the "done"
decision; `processDocument`, `addExtractionsAndWait`,
`waitForProcessingResult` and `waitForIndexingReady` all call it:

```
deadline starts when the helper is called (Java and C# processDocument: before its submit)
nominal = min(initialInterval, maxInterval)
loop:
  if no time is left: throw the timeout error (last value seen)
  wait min(nominal × jitter, time left);  nominal = min(nominal × 1.5, maxInterval)
  if no time is left: throw the timeout error            # no request after the deadline
  attempt, bounded by the time left where the transport allows
  attempt failed:  deadline passed → the timeout error;
                   else count it, the 3rd in a row is rethrown unchanged
  attempt succeeded: reset the count; return it if "done"
```

Elapsed time is a monotonic clock: Python's `time.monotonic` (a test
replaces it), and in the other four the real time since the start plus any
part of a requested wait the injected sleep didn't spend (zero in
production, where a sleep is never shorter than asked; exact with a fake
sleep). So time spent in requests counts, and a timeout shorter than the
first wait sends nothing. Each attempt is bounded by the time left: Python
passes it as the generated call's `_request_timeout` and bounds the whole
await with `asyncio.wait_for` for the same time (httpx applies its timeout
per phase and restarts the read timeout with each chunk, so a body
trickling in would otherwise outlive the deadline; the expiry is the
timeout error); TypeScript aborts the request with
`AbortSignal.timeout` and races the whole attempt against the same time,
the reading of a failed response's body to classify it included, with
that time's timer started before the attempt is (the generated call
awaits the API key or token provider before `fetch` sees the signal, so a
provider that hasn't answered, or one that works synchronously first,
would otherwise hold the wait, and so would an error body still
arriving; the expiry is the timeout error, and a reply arriving later is
never read); C# cancels a token linked to the caller's (the
caller's own cancellation stays an `OperationCanceledException`); Java sets
OkHttp's whole-call timeout on the generated call (or keeps the client's
own `callTimeout` when that is shorter; 0, none, takes the time left); PHP
sends the result poll and the readiness query on the facade's Guzzle client with `http_errors`
off and Guzzle's `timeout` set to the time left (never longer than a
`timeout` set on the injected client, never under 1 ms, which curl reads as
none). An API group the caller injected (PHP `options['apis']`, a replaced
TypeScript or Python group) is called as it is; PHP doesn't bound it, and
Python bounds it only by `asyncio.wait_for`.
The timeout error that ends a failed attempt carries that failure where it
has a slot for one: Python `__cause__`, Java `getCause()`; C#, TypeScript
and PHP's timeout errors have none. What counts as a poll failure is each
SDK's, unchanged from its document poll: Python a generated `ApiException`
or an `httpx` error, Java and PHP the generated `ApiException`, TypeScript
and C# any error but the processing error (and, in C#, cancellation, which
also covers an HttpClient timeout). Anything else the attempt or the
decision raises, the helper's own errors included, propagates at once. So a
2xx poll body the result model can't read ends the wait at once with the
decoder's error in Python, Java and PHP, and is a retried failure in C# and
TypeScript; each SDK has a test pinning its side of this.

### `waitForProcessingResult` — wait on a saved request

```
waitForProcessingResult(correlationId, options?) -> DocumentProcessingResultOutDTO
```

(`wait_for_processing_result` in Python, `WaitForProcessingResultAsync` in
C#; Java has an overload without options.) Steps 2 to 4 of the polling
algorithm for a correlation id the caller saved (from `submitDocument`, or a
timeout error), with nothing submitted: the same polling knobs and
injectable wait and random source (C# and Java reuse
`ProcessDocumentOptions`, ignoring its form fields; TypeScript takes
`PollingOptions`, which `ProcessDocumentOptions` and `AddExtractionsOptions`
extend; Python takes the knobs as keyword arguments, and a `UUID` or its
text). The id is checked before any request: Python raises `ValueError` for
one that isn't a UUID (its timeout error then always carries a `UUID`),
TypeScript (`GeminaError`) and PHP (`GeminaException`) reject an empty one,
C# and Java take a typed id (Java rejects null). The timeout error carries
the id and the last result polled, or null when no poll succeeded; its
message says to resume with `waitForProcessingResult`.

### `submitDocument` — submit without waiting

```
submitDocument(source, extractionTypes, options?) -> DocumentProcessingResultOutDTO
```

(`submit_document` in Python, `SubmitDocumentAsync` in C#.) It submits the
document once, exactly as `processDocument` does (the same endpoints,
encoding and options, minus the polling knobs), and returns the accepted
result without polling. A caller can then save `meta.correlationId` before it
waits. It is one submission, subject to the transport's built-in and
configured retry behaviour (C#'s retry policy on URL submits, OkHttp's own
resend); the SDK itself never resubmits or polls.

An empty `extractionTypes` is rejected before any request. Then the response
decides, read from its raw body before any model validation:

1. **The API's failed envelope** (`api_exception_handlers.py`): a JSON object
   with `status: "failed"` and an `errors` list whose items are all JSON
   objects, with any HTTP status and with `meta` null or not. It raises
   `GeminaProcessingError`. Its result is built from a copy of the body in
   which a missing `data` is null and a missing or null `meta` is an empty
   metadata object (no correlation id); `responseBody` keeps the body as
   sent. If the result still can't be built in the language's model, the
   malformed-response `GeminaError` is raised instead, with the status and
   body: no model-validation error leaves the helper. (Python, Java and C#
   check a correlation id's form, so `"not-a-uuid"` is malformed there.
   TypeScript and PHP read it as sent, as they read every result.)
2. **Any other status outside 200–299** raises the generated client's native
   HTTP error, unchanged: FastAPI's 422 `detail` list, a proxy's HTML, an
   empty body, a `failed` body whose `errors` is not a list of objects, a
   `307` without `Location`. It keeps the response's status and headers,
   also when the body can't be read (Java: cut off mid-read; TypeScript:
   cut off, aborted or timed out, failed by a custom `fetchApi`'s stream, or
   already read by an injected `DocumentApi` or a custom `fetchApi`). PHP
   attaches the 422's typed validation error as `getResponseObject()`, as
   the generated call does.
3. **Any other 2xx body that is not a JSON object, or says `failed`,** raises
   the malformed-response `GeminaError`, with the status and body.
4. **Otherwise the typed result,** read from the body; a body the
   language's model can't read raises the malformed-response `GeminaError`,
   with the status and body. `success`, `partial` and `empty` are returned
   as they are. Any other status (`pending`, `in_process`, or one the SDK
   doesn't know) is returned when it carries `meta.correlationId`; without
   one it raises the malformed-response `GeminaError`.

**`processDocument`'s submit is `submitDocument`'s**, rules 1 to 4, on the
SDK's own transport (Python, TypeScript, Java and PHP call
`submitDocument`, PHP except for an injected `documents` group's URL
submit, whose `ApiException` it reads by rule 1, as `submitDocument` reads
one its HTTP client raises before the response is read; C# shares its
reading).
It then returns a final result or polls the accepted one by its
correlation id (rule 4 guarantees one); an unknown status is polled. So on the submit: the API's failed envelope, whatever its
status and whether `meta` is null or not, raises `GeminaProcessingError`
with `httpStatus` and `responseBody`; any other status outside 2xx (a 3xx
included) the native HTTP error; and a 2xx body that isn't a JSON object, a
`failed` body that isn't the envelope, or a body the result model can't
read, the malformed-response error with the status and body. (Until 0.19.0
it used step 4a's reading and the generated decoder: Python, C# and Java
raised the HTTP error for the API's 409 with `meta: null`, TypeScript and
PHP the processing error, and an unreadable 2xx body leaked the decoder's
error. A 401, 402, 403 or 429 envelope on the submit is therefore the
processing error, its `httpStatus` telling them apart.) An injected
override that returns only a typed result is read from that result, as in
`submitDocument`. The timeout still carries the accepted result. **The poll
keeps step 4a**: a 401 or 429 envelope while polling must stay a transient
failure, which is why 4a needs a `meta` object.

The response is captured per call on the SDK's own transport, while the
submit still dispatches through the typed generated call, so an injected
override keeps working:
- **TypeScript:** a per-call subclass of the SDK's own `DocumentApi` calls
  the generated `…Raw` submit and reads a 2xx body after the status is
  known; any other status is read from the generated `ResponseError`. Each
  body is read once, never from a clone (node-fetch's clone stalls on a
  large body while the original is unread), and the generated reader and
  the `ResponseError` get a buffered standard Fetch `Response` with the
  same status, statusText, headers object, final URL and body (not the
  fetch library's own response class). A 2xx body that can't be read (cut
  off, aborted, or failed by a custom `fetchApi`'s stream) raises the
  generated `ResponseError` for that response, with the read failure as its
  `cause`, so its status and headers (the 202's `Location`) stay readable.
  An injected `apis.documents` is called as it is.
- **Python:** a per-call view of the API client, which also reads any 2xx
  body on both routes (the deserializer's `2XX` fallback; the generated map
  has only 202 and 422). An instance or subclass override of the generated
  submit is called as it is, on a per-call shallow copy of
  `client.documents`. A replaced `client.documents` whose type is not
  `DocumentApi` or a subclass (a mock autospecced from it, say) is called
  as it is on both routes, file and URL, with no view (and no multipart
  view on the file route).
- **C#:** URL submits read the status and raw content of the typed
  `CreateWebDocumentProcessingRequestWithHttpInfoAsync`; file submits read
  the helper transport's raw response, for both helpers. One
  `SubmitResponses.Accept` reads every submit response (`ThrowIfFailed` for
  any status outside 2xx: the envelope, else the native `ApiException`). A 2xx with no raw content (an
  injected `IDocumentApi` or `IAsynchronousClient` that returned only a
  result) is read from its typed result; any other status keeps its status
  and headers, raw content or not.
- **Java:** the helper builds the generated call (`create…Call`, the builder
  the SDK's document group overrides) and reads its response itself.
- **PHP:** file submits are `processDocument`'s hand-built request; URL
  submits are built by the generated `createWebDocumentProcessingRequestRequest`.
  Both are sent on the facade's Guzzle client with `http_errors` off, by
  both helpers, and a status outside 2xx becomes the `ApiException` the
  generated call builds (with the typed error body, a 422's
  `HTTPValidationError`), whatever the injected client's `http_errors`. An
  injected `options['apis']['documents']` is called as it is.

## 2b. `waitForIndexingReady` — wait until a document is searchable

```
waitForIndexingReady(externalId, endUserId?, options?) -> QueryMetaDTO
```

(`wait_for_indexing_ready` in Python, `WaitForIndexingReadyAsync` in C#;
TypeScript takes `endUserId` in its `IndexingWaitOptions` with the polling
knobs; C# and Java reuse `ProcessDocumentOptions` for the knobs, Java with an
overload without them.) A processing result being final doesn't mean search
finds the document yet: indexing runs after it.

**What the API reports** (gemina-api-v2 `retrieval/service.py`,
`retrieval/dal.py` `scope_index_state`). A `mode: "structured"` query whose
`filters.externalId` is set and whose effective end user is set (the
`endUserId` filter, or the end user a session token is pinned to, which
overrides it) carries `meta.indexingState` for that exact scope:
`ready` (every document uploaded with that external id for that end user has
finished processing and has its search vectors), `preparing` (still running,
**and also when no document matches**), or `unavailable` (final: a failed
extraction, no indexable content, or indexing skipped). Without an effective
end user it is null on every query, and documents uploaded without an
`endUserId` never match a scope.

**Each attempt** is one call of the generated retrieval query with
`{ mode: "structured", limit: 1, filters: { externalId, endUserId } }`,
`endUserId` left out when the caller gave none (for a pinned token; C#'s
generated model sends it as `null`, which the API reads the same way; PHP's
model also sends its defaults `skip: 0`, `sortMethod: "desc"` and
`topK: 10`, the API's own, which it can't leave out). It counts against the
retrieval rate limit like any query. Attempts run on the
one wait schedule (§2). An empty `externalId` is rejected before any request
with the language's argument error.

**Each response's `meta.indexingState`:**
- `ready` → return the `QueryMetaDTO`;
- `preparing` → wait and query again;
- `unavailable` → raise at once, reason `unavailable`;
- null or missing, with `meta` present → raise at once, reason `no_state`
  (the message says to pass `endUserId` or use a session token pinned to
  the end user);
- any other value (Python, C#, Java and PHP read a new one as their
  unknown-enum sentinel; TypeScript as the string sent) → raise at once,
  reason `unknown_state`; the message names the value (C# can only name
  `UnknownDefaultOpenApi`: its tolerant enum reader keeps no raw value).

A response with no `meta` at all (missing or null), or a body of JSON
`null`, is the malformed-response
error (`GeminaError` / `GeminaException`, "the retrieval query response has
no meta"), raised at once and not retried, in every language: it is not
`no_state`, and no decoder error leaves the helper. Where the generated
client rejects the body first (Python, Java, C#), the decoder's error is its
cause. Only C# keeps the status and body on it; the others read a typed
response and leave them empty.

The deadline raises reason `timeout`. Query failures are the schedule's
transient failures, so a 402/403 (no Document Intelligence plan, or the
API key rejected: the result poll's final 403 is not final here) or 429
(fair use) is retried twice before it is rethrown.

**Guidance the docs give.** The end user is stored from the upload: upload
with `endUserId` (the document submits take an API key and read it from the
request). A session token pinned to an end user supplies it only on the
later retrieval query, so leave `endUserId` out of the wait only on such a
client (Java has a one-argument overload for it). `unavailable` means
readiness failed for that scope and it will not become ready; ordinary
search over results already indexed may still work.

**Error:** `GeminaIndexingError` (`GeminaIndexingException` in C#, Java and
PHP), extending the base error, with `reason`, `externalId`, `endUserId`
(null when none was given) and `lastMeta` (the meta it was raised for; for a
timeout the last one received, or null). The reasons are exported as
`GeminaIndexingReason`: a `Literal` in Python, a union type in TypeScript,
string constants in C#, Java and PHP. Every message names the scope.
`GeminaTimeoutError` is not used: its id is a typed correlation id in C#,
Java and TypeScript, and its `lastResult` a processing result.

## 3. `conversation` — multi-turn chat threading

A thin STATEFUL helper over the one-shot `chat` group that threads the
server-issued `sessionId` across turns, so follow-up questions keep context.
It wraps `chat_query`; the one-shot call stays the primitive and callers may
still thread the id themselves.

Factory on the facade (idiomatic per language):

```
client.conversation(options?) -> Conversation
```

- `options` (all optional): `endUserId` (forwarded on every turn, for
  session-token / per-end-user contexts).
- Holds a single mutable `sessionId`, unset until the first turn returns.

### Methods

- `send(message) -> ChatQueryOutDTO` — the only method that hits the network.
  Calls `chat_query` with `message` (plus `endUserId`) and the current
  `sessionId` when set (omitted on the first turn). Stores the `sessionId`
  from the response before returning, so the next `send` threads it; if the
  response omits one, the previous id is kept.
- `sessionId` — read accessor for the current server session id (unset before
  the first `send` or after `reset`/`delete`), for logging/persistence.
- `reset()` — forget the session locally (clear `sessionId`); the next `send`
  starts a fresh server session. No network call.
- `delete()` — end the session server-side via the `chat` group's
  `delete_chat_session` (mirrors a "New chat" action) AND clear it locally.
  A no-op when no turn has been sent yet.

### Threading & staleness semantics

- A server session expires after **24h of inactivity**. A `send` carrying a
  stale id (idle-expired, or an id from a deleted session) surfaces the API's
  `404 CHAT_SESSION_NOT_FOUND` **unchanged** — the helper does **NOT**
  auto-retry or silently open a new session (that would drop the thread's
  context invisibly). Callers recover explicitly: `reset()` then `send` again.
- Requires a Document Intelligence plan, same as `chat_query` (402/403
  otherwise).

## 4. Unit tests (per language, mocked transport — no network)

Mock at the generated-API boundary (or HTTP layer where more natural) and
cover at minimum:

1. **Happy path**: submit → 2 non-terminal polls → `success`; result returned,
   correct correlationId used.
2. **Failure**: terminal `failed` → `GeminaProcessingError` carrying the result.
3. **Timeout**: never-terminal polls + tiny `timeoutSeconds` →
   `GeminaTimeoutError` with `correlationId`.
4. **Backoff schedule**: captured waits grow ×1.5 from 2.0 capped at max,
   with jitter within [0.8, 1.2] of the nominal value (inject a seeded/fake
   RNG or assert bounds).
5. **URL source** routes to the `/requests/web` endpoint.
6. **Two extraction types in a file submit** send one bare `extraction_types`
   multipart part per value, in order. Assert each part's value on the
   captured bytes, not a count or a substring.
7. **Scalar options are plain text**: `model_type` and `template_id` hold their
   wire string (`velox`, not `"velox"`), booleans are `true` / `false`
   (including an explicit `false`), and options left out are not sent.
8. **A URL submit's serialized JSON body carries `externalId`**, never
   `external_id`, whether the caller passed the id or the helper generated it.
9. **`submitDocument`** (§2), against the API's own bodies:
   - the accepted body (`status: "in_process"` with a known correlation id,
     as `documents/utils.py` builds it) is returned with that status and id,
     and the whole request log is exactly the one submit POST. A terminal
     fixture would return early even from `processDocument`, so it could not
     catch a submit that still polls;
   - on that fixture the captured request carries the caller's exact
     `external_id` (a known attempt UUID; an unmatched id is silently an
     ordinary upload), the ordered extraction types, `end_user_id`,
     `template_id` and all five settings, including an explicit `false` (the
     API fills an omitted setting from the account's defaults);
   - an empty type list is rejected before any request;
   - a non-terminal response without an id is malformed; a terminal success
     without an id is returned; an unknown status is returned with an id and
     malformed without one;
   - a 200 `failed` envelope raises `GeminaProcessingError`;
   - a backend-shaped 409 (`CONFLICT_ERROR`) and a 500 carrying the **same**
     correlation id both raise it, and the caught error tells them apart by
     `error_code`, gives the description and that exact correlation id;
   - the backend's 409 with `data: null` and `meta: null` raises it, with
     status 409, the original body and no correlation id; its typed result
     carries the original error entry;
   - a failed envelope with no `data` key raises it with a typed result;
   - a failed envelope whose `meta.correlationId` is `"not-a-uuid"` follows
     rule 1 for that language;
   - a FastAPI 422 `detail` body, a `307` without `Location`, and a 500 whose
     `errors` is `{}` or `["upstream unavailable"]` keep the native HTTP
     error, its status and body readable;
   - a 200 `{"status":"failed","data":null,"meta":{},"errors":["upstream
     unavailable"]}` raises the malformed-response error, asserted to be
     *not* the processing error;
   - a failure with no description exposes its status and exact raw body, on
     a 500 and on a 200 `failed`;
   - Python: `Reply(201, …)` on a URL source returns the result from
     `/requests/web`, and `Reply(200, …)` on a file does the same;
   - TypeScript, Python, C# and Java: on one client, a first submit answered
     `200 failed` is held between response capture and error construction
     while a second, answered `202 failed` with a distinct body and
     `meta: null`, completes; each error carries its own status and body;
   - TypeScript and Python: the injected-override guards run through
     `submitDocument` with an override returning a failed result: it ran
     once, no HTTP request was made, the processing error carries the result
     and the status and body accessors are empty;
   - `processDocument` still passes its own tests, and a slow submit followed
     by a timeout before the first poll still carries the accepted result (in
     Java and C#, against the deadline that started before the submit).

10. **`waitForProcessingResult`**: only GETs, on the given id; non-terminal
    polls then `success` return the result with waits 2.0, 3.0 (jitter
    factor 1.0); a `failed` result served as a 500 raises
    `GeminaProcessingError`; the timeout carries the id and the last polled
    result, and null when the deadline passes before any poll, and its
    message names `waitForProcessingResult`; a blip is retried; the API's
    lookup 404 (`CORRELATION_NOT_FOUND_ERROR`, `meta.correlationId` set) and
    the rejected key's 403 (`ACCESS_DENIED_ERROR` and `IP_NOT_ALLOWED`, `meta`
    an object of nulls, the production body) are each the native HTTP error
    after one GET, also through `processDocument`'s poll, while a 403 failed
    result under another code is the processing error and a 403 without the
    envelope is retried; an id the
    language can't take (empty, or not a UUID in Python) is rejected before
    any request; a status the SDK doesn't know keeps the wait going; a 2xx
    body the model can't read follows the language's side of §2 (pinned).
    **The deadline** (every SDK, on the shared loop): a timeout shorter than
    the first wait waits exactly the timeout and sends nothing; a request
    slower than the time left ends as the timeout after that one request; a
    third failure in a row that ends past the deadline is the timeout, not
    the failure; the first wait honours `maxIntervalSeconds` (Java: its
    options refuse an initial interval above the cap); waits ending at the
    deadline are cut to the time left (2.0, 3.0, 4.5, then 0.5 for a 10 s
    timeout).
11. **`waitForIndexingReady`**: the request's path, `mode`, `limit: 1` and
    exact `filters` (no `endUserId` value when none was given); `preparing`
    twice then `ready` returns the meta after waits 2.0, 3.0, 4.5;
    `unavailable`, a null state and an unknown state each raise after one
    request with their reason, the scope and the meta; a response without
    `meta`, and a 200 body of `null`, is the malformed-response error after
    one request; the timeout
    raises reason `timeout` with the last meta; a blip is retried, and three
    in a row rethrow the last; an empty external id sends nothing.
12. **`processDocument`'s submit**: the API's 409 with `data: null` and
    `meta: null` raises `GeminaProcessingError` with status 409, the body as
    sent and no correlation id (and its chained HTTP error where the language
    chains); a 401 envelope on the submit raises it too; a 409 whose body is
    not the envelope keeps the native HTTP error; a failed envelope the
    model can't read (`"data":{"extractions":1}`, an invalid `servedAt`) is
    the malformed-response error with the status and body, on both submits;
    C#: a `307` without `Location` with a result-shaped or an empty body is
    the native HTTP error, never a result (the other generated clients raise
    for any status outside 2xx themselves); an unknown submit status is polled
    with a correlation id and malformed without one; a 401 and a 429
    envelope with `meta: null` while polling are retried, and three in a row
    rethrow the native HTTP error.

## 5. Versioning

Package version lives in the hand-written manifest and in ONE hand-written
constants file per language (e.g. `version.ts`, `_version.py`) consumed by
the UA string. Generated metadata versions are irrelevant and discarded.

## 6. `unwrapWebhook`: verify and parse an incoming webhook

Gemina signs webhooks per Standard Webhooks v1
(https://www.standardwebhooks.com). Every language ships one function that
verifies a delivery and returns a typed event. It makes no network call and
needs no `GeminaClient`.

Signature (idiomatic per language):

```
unwrapWebhook(body, headers, secret, options?) -> WebhookEvent
```

- `body`: the raw request body exactly as received, as bytes or as a string
  (encoded as UTF-8). Callers must NOT pass a parsed-and-reserialised body:
  the signature covers the exact bytes. Each README says this first.
  (TypeScript takes a string, an `ArrayBuffer` or `SharedArrayBuffer` from any
  realm, or any `ArrayBufferView`, and
  copies the bytes the view covers before its first `await`.) A body of any
  other type, such as a parsed object or a number, fails with `invalid_body`
  at step 1: it is never read as other bytes. No body at all (null) is judged
  like an empty one. C# and Java declare the body as text or bytes, so other
  types do not compile; PHP declares it `mixed` and checks it, because a file
  without `strict_types` would otherwise turn `5` into `"5"`.
- `headers`: a mapping of header names to values. Names are matched ignoring
  ASCII case. The same header given twice with different values is rejected,
  whether the repeats arrive as separate entries, as a list, or already
  joined with ", " by an HTTP library. (Python also takes `(name, value)`
  pairs, in text or bytes; header bytes that are not UTF-8 are read with
  `surrogateescape`, as aiohttp does, and encoded back the same way for the
  signature. TypeScript also takes a fetch `Headers` object, read through
  `get(name)`, and a `Map`, whose entries are read and folded like a plain
  object's.) A value that cannot be read as text is not a
  header value: only text is a header name or value (Python also takes bytes,
  decoded as above; PHP also takes a scalar or a `Stringable`), and any other
  item, such as null, a number or an object, is skipped, never turned into
  text.
- `secret`: the endpoint's signing secret, `whsec_...`.
- `options`: `toleranceSeconds` (default **300**), and an injectable clock so
  unit tests need no real time (the same requirement as the polling wait in
  §2). The clock returns seconds since the epoch and may return a fraction;
  the helper rounds it down to whole seconds. A clock or a tolerance that is
  not a finite number, or a negative tolerance, rejects the delivery with
  `timestamp_out_of_tolerance`: it never switches the check off. Text such as
  `"300"` and a boolean are not numbers. (In C#, Java
  and PHP the tolerance is declared as an `int`, so it cannot hold a
  non-finite value at all. Do not declare it as a `double`, as Java's other
  options in seconds are: with a `double`, `NaN` makes both comparisons false
  and an old, correctly signed delivery would verify.)

Every language accepts the body both as a string and as bytes, with and
without options.

### Algorithm (identical everywhere)

Every helper implements exactly these steps, in this order. The reason names are part of the contract: they are what the shared vectors assert.

1. **Copy the body once.** Take the body as received (bytes, or a string encoded as UTF-8) and make one private copy of the bytes. Every later step, the HMAC and the JSON parse alike, reads that copy. The caller's buffer is never read again. Never parse and re-serialise before verifying. A string that is not well-formed Unicode (an unpaired surrogate) is never a received body: decoding bytes from the wire cannot produce one. Where the platform's encoder raises (Python), the helper fails with `invalid_body`. Where it substitutes the replacement character (the other languages), the helper verifies and parses the substituted bytes like any other bytes. That almost always fails at step 8. It passes only when Gemina really signed those exact bytes, and the event returned is then the one Gemina signed, because it is parsed from the same copy. No native error leaves the helper either way.
2. **Read the three headers.** For each of `webhook-id`, `webhook-timestamp` and `webhook-signature`, in that order, collect the values of every entry whose name matches when ASCII case is ignored. An entry whose value is a list contributes each item. A value that contains a comma followed by a space is a list that an HTTP library already joined (a fetch `Headers` object does this to a repeated header): split it at each `, ` and treat each part as a value. No real value of these three headers contains a comma followed by a space. No value: fail with `missing_header`. Two or more values that are not all identical: fail with `ambiguous_header`. Identical repeats count as one.
3. **Check the timestamp's form.** The text must be 1 to 12 ASCII digits and nothing else: no sign, no spaces, no separators, and it is not trimmed. Otherwise fail with `invalid_timestamp`. Twelve digits always fit a 64-bit integer, so no later step can overflow.
4. **Check the timestamp's age.** Take the clock, round it down to whole seconds, and subtract. If the absolute difference is more than the tolerance (default 300 seconds), fail with `timestamp_out_of_tolerance`. Exactly 300 passes. The clock is injectable and may return a fraction. The clock must return a finite number and the tolerance must be a finite number that is not negative. If either is not (a `NaN` from an unset environment variable is the usual cause), freshness cannot be established: fail with `timestamp_out_of_tolerance` before any arithmetic. A comparison with `NaN` is false in every language, so without this check an old delivery would pass. Where a language's own parameter type refuses such a value before the helper runs (PHP's `int` tolerance refuses `NAN` and `INF` with a `TypeError`), that refusal stands: the delivery is not accepted either way.
5. **Decode the secret.** Remove one leading `whsec_` if present. The rest must be strict base64 (see below) and must decode to at least one byte. Otherwise fail with `invalid_secret`. An empty key is refused because anyone can compute an HMAC with it.
6. **Compute** `expected = HMAC-SHA256(key, id + "." + timestamp + "." + body)`, where `timestamp` is the header's text exactly as received.
7. **Compare.** Split the signature header on single spaces. For each entry, split once at the first comma into version and signature. Skip any entry whose version is not `v1` or whose signature is not strict base64. Compare the decoded signature with `expected` in constant time. Do not stop at the first match.
8. No match: fail with `no_matching_signature`.
9. **Parse the body.** The copy must not start with the UTF-8 byte order mark (`EF BB BF`), must be valid UTF-8, and must be exactly one JSON object: no second value after it, and no `NaN` or `Infinity`. Otherwise fail with `invalid_body`.
10. **Type the data.** For `extraction.completed` and `webhook.test`, `data` must be a JSON object that holds the required fields with the right JSON types (table below). It is then converted to the generated model through the same tolerant settings the polling path uses. For `extraction.completed`, a `result` or an `error` that is present and not null must also hold the fields in the table, and the two must not both be set: the generated converters disagree about a result with missing fields (Java refuses it, TypeScript and PHP return a model with holes), so the helper decides before they run. A missing or wrongly typed field, or any failure in the conversion, fails with `invalid_body`. A known event is never returned half typed. For any other `type`, or none, `data` is returned as parsed, so a new event type never breaks an old SDK.
11. Return an event carrying the id (from the header), `type`, `timestamp`, `data` and `raw`.

**Strict base64** means the standard alphabet, with padding, and no whitespace. One expression defines it in every language, applied before the platform decoder runs:

```
^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$
```

The platform decoders disagree without it: Java and PHP accept a missing `=`, and C# skips whitespace.

**Required fields of a known event's `data`:**

| Event type | Field | JSON type |
|---|---|---|
| `extraction.completed` | `correlationId`, `status`, `resultPath` | string |
| `extraction.completed` | `resultIncluded` | boolean |
| `extraction.completed` | `result`, when present and not null | object holding `status` (string), `meta` (object) and a `data` key (its value may be null) |
| `extraction.completed` | `error`, when present and not null | object holding `status` (string) |
| `extraction.completed` | `result` and `error` | never both set |
| `webhook.test` | `message` | string |

### Result

`WebhookEvent { id, type, timestamp, data, raw }`

- `id`: the `webhook-id` header. Receivers deduplicate on it.
- `type`: `extraction.completed`, `webhook.test`, an unknown string, or null
  when the body has no `type` (never "undefined" or a missing property).
- `data`: for `extraction.completed`, the generated
  `ExtractionCompletedEventData`. Its `result` is the generated
  `DocumentProcessingResultOutDTO` and its `error` is the generated
  `FoundationDTO`, both parsed with the SAME tolerant settings the polling
  path uses. At most one of the two is set: a body with both is rejected, and
  so is a `result` or `error` that lacks its required fields. For
  `webhook.test`, the generated
  `WebhookTestEventData`. Otherwise the raw parsed value, or null when the
  body has no `data`.
- `raw`: the whole parsed body.

An unknown `type` is NOT an error. A new event type must not break an old SDK.

An unknown enum value inside `data` (a `modelType` or a result `status` the
API added later) is not an error either, and the polling path reads it the
same way. Python, Java and PHP read it as the enum's generated
`UNKNOWN_DEFAULT_OPEN_API` case (PHP: the string `unknown_default_open_api`),
C# as `UnknownDefaultOpenApi`. In those four languages only a string can be
such a value: a number, an object or an array where an enum belongs is
refused (`invalid_body`), and a null keeps the nullability the field already
had. `raw` always holds the value as sent. The typed vector
`extraction-completed-with-unknown-enum-values` pins this.

TypeScript checks no value's JSON type inside a result, for enums or for any
other field, and never has: the generated converters copy values as sent.
So TypeScript keeps an unknown enum string as it was sent, and it also keeps
a number, an object or an array where an enum (or a string) belongs, without
an error. Its static types describe what the API sends, not what a body was
checked to hold; a caller that needs the types enforced validates the values
itself. The helper's own checks (step 10's required fields, and the shape of
`result` and `error`) apply in TypeScript as everywhere.

TypeScript, whose compiler narrows through a type guard, exports one check
per known type (`isExtractionCompleted`, `isWebhookTest`). In C# and Java
`data` is typed `object` / `Object`, and the caller narrows with the
language's own `is` / `instanceof` on the generated class. Those two test
suites read a typed field that way.

### Error

One hand-written, exported type extending the language's base error:
`GeminaWebhookVerificationError(reason, message)` (`...Exception` in C#, Java
and PHP). `reason` is one of: `missing_header`, `ambiguous_header`,
`invalid_timestamp`, `timestamp_out_of_tolerance`, `invalid_secret`,
`no_matching_signature`, `invalid_body`. No other error type leaves the
helper for any input.

The reasons are exported as `GeminaWebhookVerificationReason`: a `Literal`
type in Python, a union type in TypeScript, and a class of string constants
in C#, Java and PHP. When an underlying error caused the refusal (a body that
is not JSON, say), it is chained: `__cause__` in Python, `cause` in
TypeScript, `InnerException` in C#, `getCause()` in Java, `getPrevious()` in
PHP.

### Tests

Each language runs every entry of `testdata/webhook_test_vectors.json` and of
`testdata/webhook_typed_vectors.json` (PHP: its synced copies). Each `valid`
entry must verify using that entry's `now` as the clock and yield
`expectType` (null means "no type field"). Each `invalid` entry, in either
file, must raise with exactly that entry's `reason`. Load the headers as given: two names that
differ only in case are two entries, so the loader must not fold them.

**What the vectors do not pin.** Some JSON parsers accept more than strict
JSON (Newtonsoft accepts single quotes, for example). The vectors pin the
rejections above and nothing beyond them. Only someone who holds the signing
secret can produce a signed body, so a looser parser on a signed body is not
a way in.

### Not in scope

Sending webhooks, and public-key (`v2a`) signatures. Managing endpoints is
done with the generated `webhooks` group (§1). Those routes need the
account-login JWT, the token the console signs in with. They do not accept an
API key, and they do not accept the retrieval session token that
`POST /v1/sessions/token` mints.
