# Changelog

One version number covers all six published artifacts — the five language SDKs
and `@gemina/elements`. A tag moves them together even when a release only
changes one of them, so a version present on npm, PyPI, NuGet, Maven Central
and Packagist may be a no-op republish for some of them. SDK versions are
semver and independent of the Gemina API version; each entry names the API
spec snapshot it was generated from where that matters.

Pre-1.0: minor versions carry features and may change behaviour.

## v0.25.0 — unreleased

`@gemina/elements`: the greeting arrives as a person would send it. The five
language SDKs are republished unchanged.

- `greeting` also takes an array of messages, one bubble each.
- The greeting's messages arrive one after another, each after a short
  "typing" pause (dots, hidden from screen readers) that grows with its
  length; under two seconds for two short messages. Starting to type, or a
  preference for reduced motion, shows them all at once. "New chat" types
  them again.
- Suggested questions appear once the greeting is complete. Until then the
  row, and every message still to come, keeps its place unseen, so the text
  box does not move.
- A greeting given as one string is typed too (one message): its suggested
  questions now come after a short pause instead of at once.
- "New chat" from the keyboard moves focus to the text box once the new
  conversation is drawn (the button itself leaves with the messages).
- In a right-to-left chat the "Thinking" and typing dots sit on the
  assistant's side.

## v0.24.0 — 2026-12-21

`@gemina/elements`: the chat widget can open with a greeting. The five
language SDKs are republished unchanged.

### `<GeminaChat>` opening message

- New `greeting` prop: the assistant's opening message, drawn as the first
  assistant bubble of every conversation and again after "New chat". Plain
  text, newlines split it into paragraphs. It is drawn by the widget only: it
  is never sent to the server and is not part of the stored conversation.
- New `suggestedQuestionsShown` prop: `"atStart"` shows `suggestedQuestions`
  only while the conversation is empty, as examples to begin with. The
  default, `"always"`, keeps them as before.
- The input's placeholder stays on one line: one too long for the box is cut,
  with an ellipsis where the browser draws one, instead of wrapping onto a
  second line the box does not show.
- A click on a suggested question no longer empties the text box: a draft the
  user was typing stays there, unsent. A suggested question chosen from the
  keyboard hands focus to the text box; a tap leaves focus where it was, so no
  phone keyboard opens.
- A held Enter sends once: the key's repeats send nothing.
- An empty conversation is shown from its start, so a greeting taller than the
  chat is read from its first line. The newest message stays in view as before
  once there is one.

## v0.23.0 — 2026-12-19

`@gemina/elements`: the chat widget asks for markdown answers and draws them.
The five language SDKs are republished unchanged.

### `<GeminaChat>` draws markdown answers

- The widget now asks for answers in markdown (`answerFormat: "markdown"`,
  API 1.19.0 or later) and draws tables, lists, bold and code. Pass
  `answerFormat="plain"` to keep plain text: the request is then the one the
  widget sent before.
- An answer is drawn as markdown only when the response says it is one. Small
  talk and answers from an older API are plain and are shown as they are.
- Against an API older than 1.19.0, which refuses the field, the widget asks
  again without it, once, and stops sending it.
- An answer quotes your users' documents, so its text decides nothing about
  what the page draws: raw HTML is shown as text, no image is drawn, a link
  keeps its words and loses its address, and no `id`, `class`, event handler
  or form control comes from an answer. Headings are drawn small.
- A wide table scrolls sideways inside its bubble. An answer that could hold
  a table of more than 5,000 cells is shown as plain text.
- Each paragraph, list and table finds its own direction, so Hebrew and
  English in one answer both read the right way. Code is always left to
  right.

### New: `<GeminaChatAnswer>`

Draws one answer outside the widget, with the same rules: for a page that
shows a saved conversation read back from `GET /v1/chat/sessions/{id}`.

### Bundle size and dependencies

The markdown parser (markdown-to-jsx 9.11.0, MIT) is built into the package
at one pinned version; installing the package adds nothing else to your
dependency tree. It adds about 40 kB (gzip) to a bundle that imports
`<GeminaChat>`. Its licence is in `THIRD_PARTY_NOTICES.md`, shipped with the
package. `@gemina/elements` now uses `@gemina/sdk` 0.22 (it used 0.8).

## v0.22.0 — 2026-12-19

The chat answer format: ask for a markdown answer, and read which format an
answer is in. Spec snapshot `gemina-1.19.0.json` (API 1.19.0).

### Use this version only against API 1.19.0 or later

**The Python, C#, Java and PHP clients send `answerFormat: "plain"` on every
chat query that does not set the field, and an API older than 1.19.0 refuses
a field it does not know.** Their generated models hold the spec's default
and write it like a value the caller set, so the key also goes out on the
conversation helper's turns. Against an older API every chat query from
these four clients is refused. TypeScript does not send the key unless you
set it.

### Breaking (C#): three chat model constructors

The generated C# models take every property as a constructor argument, in
alphabetical order. `answerFormat` is now the first parameter of
`ChatQueryInDTO`, which was `(endUserId, message, sessionId)` and is
`(answerFormat, endUserId, message, sessionId)`. It is also the first of
`ChatMessageOutDTO` and the second, after `answer`, of `ChatQueryOutDTO`.

- **Binary:** an assembly compiled against an earlier SDK that constructs
  any of the three fails at run time with this one until it is recompiled,
  however it passed its arguments.
- **Source:** after recompiling, a `ChatQueryInDTO` built with positional
  arguments is wrong, and the build does not always say so.
  `new ChatQueryInDTO(null, "text")` was a query with no end user. It still
  compiles, and now throws `ArgumentNullException` when it runs: the null
  lands on `answerFormat`, the text on `endUserId`, and `message` is left
  out. Look at every positional construction rather than relying on the
  build, and use named arguments, as the README's samples do:
  `new ChatQueryInDTO(message: "text")`. Code that uses named arguments is
  unaffected.
- `ChatQueryOutDTO` and `ChatMessageOutDTO` are models the API returns, so
  only code that builds one itself, a test double for example, is affected.
  Use named arguments there too. Code that only reads responses is
  unaffected.

### Every language

- **Ask for a markdown answer.** `ChatQueryInDTO`, the body of `chatQuery`
  (`POST /chat/query`), has `answerFormat`: `plain`, the default, or
  `markdown` (GitHub-flavoured markdown: tables, lists, bold) for a client
  that renders it. See "Chat with your documents" in each README for a
  sample.
- **The answer says which format it is in.** `ChatQueryOutDTO`, the answer
  of `chatQuery`, has `answerFormat`: `plain` or `markdown`. It can be
  `plain` when markdown was asked. It is a string and not an enum, so a
  value the API adds later is read as it was sent.
- **So does each transcript message.** `ChatMessageOutDTO`, a message of
  `getChatSession`, has `answerFormat`: `markdown` or `plain` on an answer,
  and null on user messages and on answers stored before API 1.19.0, which
  are plain. TypeScript reads the null as `undefined`.
- **Draw `answer` as markdown only when the response's `answerFormat` says
  `markdown`.** Check the response, not what you asked for. A plain answer
  holds document data as it is, so a `*` or `_` in it is not formatting. The
  same rule holds for a transcript message's `content`. An answer with no
  format is plain. On `ChatQueryOutDTO`, where the key is missing, Python,
  Java and PHP read `plain`, C# reads null and TypeScript `undefined`. On a
  transcript message a missing or null format reads as null in Python, C#,
  Java and PHP, and as `undefined` in TypeScript.
- **Render a markdown answer safely.** An answer quotes your documents. Use
  a markdown renderer that does not turn raw HTML, images or links from an
  answer into page elements. (`@gemina/elements` draws none of them.)
- **The conversation helpers keep plain.** `client.conversation()` in each
  language does not set `answerFormat`, so its answers are plain, as before.
  For a markdown answer use the generated call, `chatQuery` with
  `answerFormat`, and pass the `sessionId` yourself in a multi-turn chat.

### Java

- **`answerFormat` is no longer an additional property.** On 0.21.0 a chat
  answer's or a transcript message's `answerFormat` could only be read from
  the additional properties. It is a declared field now and is not put
  there: `getAdditionalProperty("answerFormat")` returns null. Use
  `getAnswerFormat()` on `ChatQueryOutDTO` and `ChatMessageOutDTO`.

## v0.21.0 — 2026-12-16

When usage figures were last rebuilt, exact enterprise amounts and a time
zone for the document list dates. Spec snapshot `gemina-1.18.0.json` (API
1.18.0). It also carries API 1.15.0 to 1.17.1, which no SDK release had.

### Breaking (C#, Java, PHP, Python): two document list calls gain `timezone`

From API 1.17.0, on the same two calls 0.20.0 changed.
`findDocumentExtractionsByUser` gains `timezone` after `toDate` and before
`sortField`. `findDocumentsByUser` gains it last, after `toDate`. TypeScript
passes a request object, so no argument moves there.

**On `findDocumentExtractionsByUser`, every argument passed by position
after `toDate` now lands on the parameter before the one it was meant for.**
What happens then depends on the two parameters' types: the call stops
compiling, raises before anything is sent, is refused by the API (a
`sortField` read as `timezone` gets a 422, "Unknown time zone."), or
succeeds and filters by the wrong thing. In C#, PHP and Python an
`endUserId` passed by position with nulls before it is now sent as
`external_id`, and a `documentId` as `extraction_id`: the call returns a
different list with no error. Do not rely on an error to find these calls.
Look at each one and name every argument after `toDate`.

- **C#:** every overload of both calls on `DocumentApi` and on its
  `IDocumentApiSync` and `IDocumentApiAsync` interfaces changes. Code
  compiled against an earlier SDK must be recompiled, and a class that
  implements one of the interfaces must add the parameter. On
  `FindDocumentsByUser*`, a call that passes `operationIndex` (or the
  `…Async` forms' cancellation token) by position normally no longer
  compiles. Named arguments are unaffected.
- **Java:** the parameters are positional, so every call to the two methods
  (and their `WithHttpInfo`, `Async` and `Call` forms) stops compiling until
  it passes the new one; pass `null` to leave it out. Code already compiled
  against an earlier SDK fails on these calls with `NoSuchMethodError` until
  it is recompiled. A subclass of `DocumentApi` that overrides one of these
  methods must add the parameter too: with the old parameters it no longer
  overrides anything.
- **PHP:** the rule above holds for `findDocumentExtractionsByUser` and its
  `WithHttpInfo`, `Async`, `AsyncWithHttpInfo` and `Request` forms. On
  `findDocumentsByUser` only a `$contentType` passed by position moves. A
  class that extends `DocumentApi` and overrides one of these methods with
  the old parameter list must add the parameter, or PHP refuses to load it.
  Use named arguments (`sort_field: 'created_at'`).
- **Python:** the rule above holds for `find_document_extractions_by_user`
  and its `_with_http_info` and `_without_preload_content` forms. On
  `find_documents_by_user` (and its two forms), only the underscore request
  options (`_request_timeout` and the rest) move, when they are passed by
  position. Pass arguments by keyword.

### Breaking (C#): two response model constructors

The generated C# models take every property as a constructor argument, in
alphabetical order. `UsageSummaryOutDTO` gains `dataRefreshedAt` (fourth,
after `createdAtTimestamp`) and `EnterpriseTransactionOutDTO` gains
`amountCentsDecimal` (second, after `amountCents`). Both are models the API
returns, so only code that builds one itself, a test double for example, is
affected: an assembly compiled against an earlier SDK that constructs either
fails at run time until it is recompiled, and a construction that passes
arguments by position must be checked. Use named arguments. Code that only
reads responses is unaffected.

### Every language

- **When the usage figures were last rebuilt (API 1.18.0).**
  `UsageSummaryOutDTO`, the answer of `getMyUsage`
  (`GET /enterprise/me/usage`), has `dataRefreshedAt`. The API now answers
  from daily summaries that it rebuilds in the background: today's every few
  minutes, earlier days less often until they are final. `dataRefreshedAt`
  is when the summaries for the period asked for were last rebuilt, in UTC;
  while any of its days can still change, it is the oldest rebuild among
  those days. Usage from the last few minutes may
  not be included yet. It is null when that time is not known (the figures
  are still returned), and absent on an API older than 1.18.0. Like the
  API's other times it is sent without an offset
  (`"2026-12-15T21:19:52.214325"`), and each language reads it as it reads
  those: Java, through `GeminaClient`, as a UTC `OffsetDateTime`; Python as
  a naive `datetime`; C# as a `DateTime` of `Kind` `Unspecified`, with the
  value as sent; TypeScript as a `Date` in the machine's time zone and PHP
  as a `\DateTime` in PHP's default time zone, so where that zone is not UTC
  the instant is shifted by its offset (TypeScript also keeps milliseconds
  only, and reads a null as `undefined`).
- **Exact enterprise amounts (API 1.15.0).** `EnterpriseTransactionOutDTO`,
  an item of `getMyTransactions`, has `amountCentsDecimal`: the exact charge
  in cents as a decimal string (`"1.35"`). `amountCents` is the same charge
  rounded up to a whole cent. The cycle invoice sums the exact amounts and
  rounds up once, so a sum of `amountCents` can come out higher than the
  invoice. Keep the value a string or parse it into a decimal type, not a
  float. The API sends it on every transaction from 1.15.0; the type allows
  null so that an answer without it still reads.
- **A time zone for the list dates (API 1.17.0).** `findDocumentsByUser` and
  `findDocumentExtractionsByUser` take `timezone`, an IANA name such as
  `Asia/Jerusalem`. `fromDate` and `toDate` are then whole days in that zone,
  both ends inclusive; without it they stay UTC days. The API refuses a zone
  it does not know with a 422.
- **Feedback docs (API 1.15.1 to 1.16.0).** The generated docs of the
  feedback call (in PHP, only those of the model) and of
  `ExtractionValidationInDTO.data` say which fields to send, what leaving a
  field out means and how text and company names are compared. The READMEs'
  feedback samples say the same: send every field you checked, with the
  schema's keys unchanged. No code changes.

### Java

- **The two new fields are no longer additional properties.** On 0.20.0 a
  response's `dataRefreshedAt` or `amountCentsDecimal` could only be read
  from the additional properties. They are declared fields now and are not
  put there: `getAdditionalProperty(...)` returns null for them, and
  `getAdditionalProperties()` itself is null when nothing else is in it. Use
  `getDataRefreshedAt()` and `getAmountCentsDecimal()`.

## v0.20.0 — 2026-12-06

Webhook endpoint filters and document list dates. Spec snapshot
`gemina-1.14.0.json` (API 1.14.0). It also carries API 1.13.0, which no SDK
release had: dates on the documents list and a document filter on the
extractions list.

### Breaking (C#): five webhook model constructors

The generated C# models take every property as a constructor argument, in
alphabetical order. With the filter fields, five constructors change:
`WebhookEndpointCreateInDTO`, `WebhookEndpointUpdateInDTO`,
`WebhookEndpointOutDTO`, `CreatedWebhookEndpointOutDTO` and
`WebhookEndpointListOutDTO`. The create model's was
`(description, url)` and is now
`(apiKeyIds, description, includeConnectedApps, scope, url)`.

- **Binary:** an assembly compiled against an earlier SDK that constructs
  any of the five fails at run time with this one until it is recompiled,
  however it passed its arguments.
- **Source:** after recompiling, a call that passes arguments by position is
  wrong, and not always loudly. Most stop compiling. Some still compile and
  bind to the wrong parameter: `new WebhookEndpointCreateInDTO(null, url)`
  was valid and now passes `url` as the description, then throws at run time
  because the URL is null. Look at every positional construction of the five
  models rather than relying on the build, and use named arguments, as the
  README's sample does. Code that uses named arguments, or only reads
  responses, is unaffected.
- **The unknown member moves.** `DisabledReasonEnum` on `WebhookEndpointOutDTO`
  and `CreatedWebhookEndpointOutDTO` gains `NoActiveKeys` as 6, and
  `UnknownDefaultOpenApi` moves from 6 to 7. Code compiled against an earlier
  SDK that compares a reason with the unknown member must be recompiled
  (which the constructor change already requires).

### Breaking (C#, Java, PHP, Python): two document list calls gain parameters

From API 1.13.0. `findDocumentExtractionsByUser` gains `documentId` (the
extractions of one document, by the parent document's id), inserted before
`withPurged`. `findDocumentsByUser` gains `fromDate` and `toDate` (whole UTC
days, inclusive), after `withPurged`. TypeScript passes a request object and
is unaffected.

- **C#:** every overload of both calls on `DocumentApi` and on its
  `IDocumentApiSync` and `IDocumentApiAsync` interfaces changes. Code
  compiled against an earlier SDK must be recompiled, and a class that
  implements one of the interfaces must add the parameters. On
  `FindDocumentExtractionsByUser*`, a call that passes `withPurged` or
  `operationIndex` by position no longer compiles; on `FindDocumentsByUser*`,
  one that passes `operationIndex` (or the `…Async` forms' cancellation
  token) by position no longer compiles. Named arguments are unaffected.
- **Java:** the parameters are positional, so every call to the two methods
  (and their `WithHttpInfo`, `Async` and `Call` forms) stops compiling until
  it passes them; pass `null` to leave them out.
- **PHP:** a `$with_purged` passed by position to
  `findDocumentExtractionsByUser` (and its `WithHttpInfo`, `Async` and
  `Request` forms) is now sent as `document_id`, and the API refuses it with a
  422. A `$contentType` passed by position moves one place on that call and
  two on `findDocumentsByUser`, which gains `$from_date` and `$to_date`
  before it. Use named arguments (`with_purged: true`).
- **Python:** a `with_purged` passed by position to
  `find_document_extractions_by_user` is now read as `document_id` and
  refused by validation before anything is sent. Pass it by keyword.

### Every language

- **Webhook endpoint filters.** The endpoint create, update and response
  models have `scope` (`"all"` or `"selected"`), `apiKeyIds` (ids of API keys
  you created on the account) and `includeConnectedApps` (also receive the
  results of AI apps signed in to your account). The endpoints list has
  `maxEndpoints`, how many endpoints the account may have (up to 10). See
  "Receiving webhooks" in each README for a sample that adds an endpoint for
  one API key.
- **Send `scope` on every create, also when it is `"all"`.** The API refuses
  (409) a create without `scope` when the account already has an endpoint. An
  SDK older than 0.20.0 has no filter fields, so a create made through its
  model never sends `scope`: it can make an account's first endpoint (which
  listens to everything) and is refused for any other. TypeScript, C# and
  Java do not compile the README's sample with an older SDK; Python, PHP and
  plain JavaScript drop the three fields without an error. (Java's models
  can carry extra properties in a request body; a create that carries
  `scope` that way is read as one that sends a filter.)
- **A create is not idempotent.** A repeated create adds another endpoint
  with the same URL, and both receive every matching result. If a create's
  answer was lost, list the endpoints before trying again.
- **A new `disabledReason`, `no_active_keys`:** every API key a `"selected"`
  endpoint listens to was revoked and it does not listen to connected apps.
  Only an account that uses filters can see it. Before upgrading, an
  installed SDK reads it as the unknown value (TypeScript passes the string
  through under a type that lists only the five earlier values, so a lookup
  table of exactly those five returns `undefined` for it: give it a
  fallback). After upgrading, code that lists every value must add the new
  one: a TypeScript `Record` over the exported union stops compiling, and so
  does a Java `switch` expression with no `default`.
- **Document list dates (API 1.13.0).** `findDocumentsByUser` takes
  `fromDate` and `toDate`; `findDocumentExtractionsByUser` takes `documentId`.
  The date descriptions on both extractions lists now say what the API does:
  whole UTC days, both ends inclusive.
- **The 422 on the three list routes** (`GET /documents/user`,
  `/documents/extractions` and `/documents/extractions/user`) can now also be
  the API's failure envelope (`FoundationDTO`), for example when `from_date`
  is after `to_date`, besides the validation error. Python and PHP read that
  422's body as `PurgeChatSession422Response`, the union of the two that the
  generated code already had for another route, instead of
  `HTTPValidationError`: in Python the validation error is its
  `actual_instance`. The other languages do not type error bodies.
- The generated docs for the endpoint create, list and update calls describe
  several endpoints and the filter, and the API description's docs link is
  `https://www.gemina.co/docs`.

### C#

- **A `WebhooksApi` you construct yourself, before 0.20.0.** `client.Webhooks`
  reads an enum value it does not know as `UnknownDefaultOpenApi`; a
  generated API class you construct yourself keeps the generator's strict
  reading. On an account with an endpoint disabled for `no_active_keys`,
  such a class in 0.17.0 to 0.19.0 cannot read any answer that carries the
  endpoint: the list, get, update, create and rotate. 0.17.0 to 0.18.0
  return `null` with no error, and 0.19.0 throws. A rotation still happens on
  the server, so its new secret is lost. Use `client.Webhooks`, or upgrade
  before rotating. 0.20.0 knows the value.

### Docs

- The READMEs and package metadata link the docs at
  `https://www.gemina.co/docs` (was `https://console.gemina.co/docs`).

## v0.19.0 — 2026-12-02

Wait on a request you saved, wait until a document is searchable, waits
that keep their deadline, and errors that no longer hide: C#'s generated
calls never return `null` for a result, PHP's enum getters are documented as
the strings they return, `processDocument` reads a refused submit the way
`submitDocument` does, and a body the models can't read is the
malformed-response error. Spec snapshot unchanged (`gemina-1.12.0.json`).

### Breaking (C#)

- **A generated call no longer returns `null`.** Every typed `*Api` call
  (`client.Documents`, `client.Retrieval`, `new DocumentApi(cfg)`, …)
  returned `null` in two cases, which now throw:
  - **No response** (DNS, TLS, refused connection, timeout): the call throws
    the underlying exception (an `HttpRequestException`, say) instead of
    returning `null`, and so does its `…WithHttpInfo` twin, which returned a
    status-0 `ApiResponse`. A cancelled token throws
    `OperationCanceledException`, and so does an HttpClient timeout. A
    Polly retry policy that runs out on a response it handles (a 503, say)
    keeps that response: the `ApiException` with its status, body and
    headers, from both calls.
  - **A 2xx body the model can't read** (an HTML page, an empty body, a
    union result such as `ChangePlan`'s that none of its schemas reads): the
    call throws `ApiException` with the real status, the body as received
    and the headers. `…WithHttpInfo` still returns that response, with a
    null `Data` and the decode error in `ErrorText`, for code that reads the
    raw body. (A union-typed call threw `InvalidDataException`, from
    `…WithHttpInfo` too, and lost the response.)
  - **A 3xx** (a redirect without `Location`, which is not followed) throws
    `ApiException` with its status, body and headers, as an error status
    does; it returned the body read as a result.
  - **Migrating:** remove `null` checks on generated results and catch the
    exceptions instead; code that read `StatusCode == 0` from
    `…WithHttpInfo` catches the transport exception.

### Breaking (Python, C#, Java)

- **`processDocument`'s refused submit is the processing error.** The API's
  failure envelope with `meta: null` (its 409 for a guided upload with the
  wrong types, or a 401, 402, 403 or 429 envelope on the submit) raised the
  generated HTTP error (`ApiException`). It now raises the processing error
  (`GeminaProcessingError`, `GeminaProcessingException` in C# and Java),
  as `submitDocument` does; read its `httpStatus` to tell them apart. The
  HTTP error is chained: Python `__cause__`, C# `InnerException` (with the
  response's headers, `Retry-After`), Java `getCause()`.

### Breaking (TypeScript, C#, PHP): the poll reads responses one way

- **TypeScript, PHP: an auth or rate-limit envelope while polling is
  retried.** While polling, a failed body is the processing error only when
  it has a `meta` object, as Python, C# and Java already read it. The API's
  envelope with `meta: null` (a 401 or 429 while polling) ended the wait as
  the processing error at once; it is now a transient failure, retried, and
  the third in a row rethrows the native HTTP error (`ResponseError`,
  `ApiException`). A `failed` body the result model can't read keeps the
  HTTP error (retried) in every language.
- **C#, PHP: an unknown processing status keeps the wait going.** The
  terminal statuses are `success`, `partial`, `empty` and `failed`; any
  other, including one this SDK version doesn't know, is polled until the
  deadline (then the timeout error, carrying it), as Python, Java and
  TypeScript already did. C# and PHP returned it as final. On
  `processDocument`'s submit such a status with a correlation id is polled,
  and without one is the malformed-response error.
- **PHP: every generated call reports a date-time the model can't read as
  `InvalidArgumentException`** (chaining DateTime's own exception, which
  differs between PHP 8.1 and 8.3), like every other value a model rejects.

### Breaking (every language): a request the poll can't find or won't accept

- **The API's lookup 404 while polling is the HTTP error, at once.** The
  poll answers a correlation id that doesn't exist or isn't the API key's
  with a 404 failure envelope (`CORRELATION_NOT_FOUND_ERROR`) whose `meta`
  carries the id, so every SDK read it as a failed document and raised the
  processing error. `processDocument`, `addExtractionsAndWait` and
  `waitForProcessingResult` now rethrow the generated HTTP error (`ApiException`,
  TypeScript `ResponseError`) with its 404 and body after that one request:
  a wrong id or key isn't retried. C#'s `GetProcessingResultAsync` throws
  the same `ApiException`. Any other 404 keeps its reading.
- **The API's 403 rejecting the API key while polling is the HTTP error, at
  once.** A revoked, unknown or console key, a disabled or unverified
  account (`ACCESS_DENIED_ERROR`) and a source IP outside the key's
  allowlist (`IP_NOT_ALLOWED`) get a 403 failure envelope whose `meta` is an
  object of nulls, which every SDK also read as a failed document. The same
  helpers now rethrow that HTTP error after the one request, unretried: the
  first such 403 ends the result wait, also when a credential provider is
  configured (TypeScript calls its API key provider on every GET). A 403
  under another error code, or without the envelope, keeps its reading.

### Every language

- **`waitForProcessingResult`** (`wait_for_processing_result` in Python,
  `WaitForProcessingResultAsync` in C#) waits on a correlation id you saved,
  from `submitDocument` or a timeout error, and returns the final result. It
  polls exactly as `processDocument` does after its submit, with a new
  deadline and the same options, and submits nothing. The id is checked
  first: Python raises `ValueError` for one that isn't a UUID (the timeout
  error then always carries a `UUID`), TypeScript and PHP reject an empty
  one; C# and Java take a typed id.
- **`waitForIndexingReady`** (`wait_for_indexing_ready` in Python,
  `WaitForIndexingReadyAsync` in C#) waits until the documents uploaded with
  one `externalId` for one end user are searchable, and returns the query's
  `QueryMetaDTO`. Upload them with `endUserId`: the document submits store
  the end user from the upload request. Leave `endUserId` out of the wait
  only on a client whose session token is pinned to that end user (Java has
  a one-argument overload for it). An id pair that matches nothing waits
  until the timeout. Each attempt is one retrieval query and counts against
  its rate limit. It raises the new `GeminaIndexingError`
  (`GeminaIndexingException` in C#, Java and PHP), whose `reason` is
  `unavailable` (readiness failed for that scope and it won't become ready;
  a search over results already indexed may still work), `no_state` (no end
  user given or pinned), `unknown_state` or `timeout`, and which carries the
  scope and the last meta. A query response without `meta`, or a body of
  JSON `null`, is the malformed-response error.
- **One wait schedule, and it keeps its deadline.** Every helper that waits
  (`processDocument`, `addExtractionsAndWait` and the two above) runs one
  loop. Its deadline now counts real time, time spent in requests included:
  each wait is cut to the time left, no request starts after the deadline,
  and a request that fails once the deadline has passed ends the wait as the
  timeout error, not as the request's error. Each request is bounded by the
  time left: Python `_request_timeout` and `asyncio.wait_for` (so a body
  trickling in can't keep it past the deadline), TypeScript an
  `AbortSignal`, and the wait stops waiting for the request, and for the
  reading of an error's body, at the deadline (so an API key or token
  provider that hasn't answered, or an error body still arriving, can't
  hold it), C#
  a cancellation token linked to yours, Java OkHttp's call
  timeout (a shorter `callTimeout` on your client is kept), PHP
  Guzzle's `timeout` on the requests the facade sends (a PHP API group you
  inject is called as it is, unbounded). Until now the five differed: Python,
  Java and PHP could poll once after the deadline and return success,
  PHP's deadline counted only its sleeps, TypeScript gave up before a wait
  that would cross the deadline, and C# and Java let the first wait run past
  `maxIntervalSeconds` (C# now caps it; Java's options already refuse an
  initial interval above the cap).
- **`processDocument` submits exactly as `submitDocument` does**, its
  response rules included, then polls what was accepted. The API's failure
  envelope, with any HTTP status and `meta` or not, raises the processing
  error, which now carries `httpStatus` and `responseBody` and (Python, C#,
  Java, PHP) the generated HTTP error as its cause for a non-2xx. Python, C#
  and Java: see Breaking above. TypeScript and PHP: a `failed` error body
  whose `errors` is not a list of objects now keeps the native HTTP error.
  A 2xx `failed` body that isn't the envelope is the malformed-response
  error, as in `submitDocument`.
- **A body the result model can't read is the malformed-response error**
  (`GeminaError` / `GeminaException`, with the status, the body as received
  and the model's error as its cause), on both submits of both helpers, at
  any status: a 2xx body that isn't JSON or that the model refuses, and a
  failed envelope whose `data` or `meta` the model refuses. They leaked the
  decoder's error (Python `JSONDecodeError` or `TypeError`, TypeScript
  `SyntaxError` or `TypeError`, Java Gson's `JsonSyntaxException` or a
  `ClassCastException`, C# Newtonsoft's exceptions on the file submit, PHP
  `InvalidArgumentException` or DateTime's exception), or (PHP) a
  `GeminaException` without the response.
- **Timeout errors name `waitForProcessingResult`** as the way to resume.
- Rules: `docs/HELPER_CONTRACT.md` §2 and §2b; tests: §4 #10 to #12.

### Python

- Each poll passes `_request_timeout`; a replaced `client.documents` or
  `client.retrieval` must accept it, as the generated methods (and mocks
  autospecced from them) do.

### TypeScript

- The polling options are one exported `PollingOptions`, which
  `ProcessDocumentOptions` and `AddExtractionsOptions` extend; their fields
  are unchanged.
- An injected `DocumentApi` is still called as it is by `processDocument`.
- The published type declarations compile in a Node project without the DOM
  lib (`lib: ["es2022"]` with `@types/node`, `skipLibCheck: false`); 0.18.0
  failed there with TS2304 on `RequestCredentials` and
  `WindowOrWorkerGlobalScope`. `FetchAPI` and the `credentials` option keep
  their shapes (the DOM's fetch signature, `RequestInit['credentials']`), so
  browser projects see no change. CI type-checks the built `.d.ts` and
  `.d.cts` as a Node consumer (on that Node's `@types/node`) and as a browser
  consumer.
- The package's `import` and `require` export conditions carry their own
  types (`index.d.ts`, `index.d.cts`): `require('@gemina/sdk')` type-checked
  against the ESM declaration and failed under `module: "Node16"` (TS1471).
  CI now installs the packed tarball and compiles ESM and CommonJS consumers
  that import `@gemina/sdk` by name, under `NodeNext` and `Node16`.

### Java

- **Migrating a `DocumentApi` subclass or mock:** the helpers now send the
  generated `…Call` builders instead of calling the typed methods.
  `processDocument` submits through `createDocumentProcessingRequestCall` /
  `createWebDocumentProcessingRequestCall` (as `submitDocument` already
  did), `addExtractionsAndWait` through `addDocumentExtractionsCall`, and
  every wait polls `getDocumentProcessingResultByCorrelationIdCall` (and
  `retrievalQueryCall`) through the group's `ApiClient.execute`. Code that
  overrides or stubs the 0.18 typed methods (`createDocumentProcessingRequest`,
  `addDocumentExtractions`, `getDocumentProcessingResultByCorrelationId`) is
  no longer reached by the helpers: override the `…Call` builders, or for
  the polls `ApiClient.execute`, instead.
- `addExtractionsAndWait`: a 2xx add-on response the model can't read, or
  without `pollCorrelationId`, is the malformed-response `GeminaException`
  with the status, body and the model's error as cause (the generated
  validator's `IllegalArgumentException` leaked before). A rejected request
  is still the generated `ApiException`.
- Each wait's request is bounded by the smaller of the time left and the
  OkHttp client's own `callTimeout` (0, none, takes the time left).
- `waitForIndexingReady(externalId)`, an overload without `endUserId`, for a
  client whose session token is pinned to the end user.

### C#

- `ProcessDocumentAsync` submits as `SubmitDocumentAsync` does: the URL
  submit calls the generated `CreateWebDocumentProcessingRequestWithHttpInfoAsync`
  (not the typed `CreateWebDocumentProcessingRequestAsync`), so a mocked
  `IDocumentApi` must set that one up. A 3xx submit on either route is the
  `ApiException` (a result-shaped 307 body was accepted as the result). A 2xx
  URL submit the model can't read stays the malformed-response
  `GeminaException` it was in 0.18.0, now with `HttpStatus` and
  `ResponseBody`.
- `WaitForIndexingReadyAsync` faults its task for an empty `externalId`
  instead of throwing at the call.

### PHP

- Getters of enum-typed fields (`DocumentProcessingResultOutDTO::getStatus()`,
  say) were documented as returning the enum's constants class, but return
  its string. They are now documented `string|null` (a model built with
  the public constructor holds null until the field is set; `string` only
  for a required field with a default, none today; arrays `string[]|null`),
  their setters `string` (`string|null` when optional or nullable; arrays
  `string[]`), so PHPStan accepts `(string) $result->getStatus()` and
  `=== ResponseStatus::FAILED`, and asks for a null check before
  `strtolower($result->getStatus())`. Documentation only: the values and
  their validation are unchanged.
- The readiness query is sent by the facade with `http_errors` off and its
  status checked first, so an injected Guzzle client with `http_errors`
  disabled still gets the native `ApiException` for a 429 (retried) instead
  of an unexpected-type `GeminaException`. The result poll and
  `processDocument`'s two submits are sent the same way (an API group
  injected through `options['apis']` is called as it is), so a 404 while
  polling is retried and a 422 on the URL submit is the native
  `ApiException` with the typed validation error. On the URL submit, a 2xx
  body that isn't JSON is now the malformed-response `GeminaException`, as on
  the file route (it was `ApiException`); an error status on the file submit
  now carries the generated call's message and, for a 422, the typed
  validation error (status, headers and body unchanged).
- `submitDocument`'s processing error for the API's failed envelope on an
  HTTP error chains the generated `ApiException` (`getPrevious()`), as
  `processDocument`'s does: `processDocument` now submits through
  `submitDocument` (an injected `apis['documents']` URL submit is still
  called as it is). Both read the `ApiException` raised before the response
  is read (a Guzzle handler that throws `RequestException` for the error
  status) by the same rule: the failed envelope is the processing error,
  chaining it, and any other body rethrows it.

### Not changed, known

- What counts as a transient poll failure stays each SDK's own (contract §2,
  "One wait schedule"): a 2xx poll body the result model can't read ends the
  wait at once with the decoder's error in Python, Java and PHP, and is
  retried in C# and TypeScript (the third rethrown). Tests pin it in each.
- The timeout error that ends a failed request carries that failure in
  Python (`__cause__`) and Java (`getCause()`); C#, TypeScript and PHP's
  timeout errors have no slot for it.
- C#: an HttpClient timeout surfaces as `OperationCanceledException` and is
  not retried; the poll's own reader (`GetProcessingResultAsync`'s) still
  reads a result-shaped 3xx body as a result; `unknown_state`'s message
  names `UnknownDefaultOpenApi`, because the tolerant enum reader keeps no
  raw value.
- PHP: the readiness query also sends the model's defaults (`skip: 0`,
  `sortMethod: "desc"`, `topK: 10`), the API's own defaults; the generated
  model can't leave them out.
- A terminal `partial` result served with HTTP 500 (one extraction failed,
  another's result purged) is a poll failure in every language, retried and
  the third rethrown as the HTTP error: the poll recovers only `failed` bodies.
- Java: the deadline reached while Gson reads a 2xx poll or query body
  surfaces as Gson's `JsonSyntaxException` (result poll) or the
  malformed-response `GeminaException` (readiness query), not the timeout.
- PHP: an error response whose body the typed error model rejects (a 429 with
  `"errors":{}`) throws the model's `InvalidArgumentException` in place of
  the `ApiException`, so its status and `Retry-After` are lost.
- PHP: a date-time sent as a non-string (`"createdAt": {}`) throws PHP's
  `TypeError` from the generated decoder, not the malformed-response error.
- C#: a failure envelope followed by more data (`{…}garbage`) is read as the
  envelope; the trailing data is ignored.
- TypeScript: a result poll answered 200 with a body of JSON `null` throws a
  `TypeError`, as in 0.18.0 (the readiness query's is the malformed-response
  error).
- `waitForIndexingReady` retries the API's 403 for a rejected API key like
  any query failure (the third in a row is rethrown); only the result poll
  rethrows it at once.
- `addExtractionsAndWait`: a 2xx add-on response without
  `pollCorrelationId` is the malformed-response error only in Java;
  Python, TypeScript, C# and PHP keep 0.18.0's behaviour for it.
- TypeScript: a synchronous API key provider that returns after the
  deadline can still let one poll request go out.
- TypeScript: after a timeout, an abandoned poll attempt may still start
  reading a late error body.

## v0.18.0 — 2026-11-30

Non-ASCII and linked file names, resume without a file, C# results with no
purge reason, and `submitDocument`, which returns the request id before any
waiting. Spec snapshot unchanged (`gemina-1.12.0.json`).

### Breaking (C#)

- `PurgeReason` on `ExtractionMetaOutDTO` and `ExtractionViewMetaOutDTO` is
  now `PurgeReasonModel?`, and both constructors take it nullable. It was
  non-nullable, which the generator emits for a required nullable enum. So
  the generated poll (`client.Documents`, `new DocumentApi(cfg)`) returned
  `null` for every finished result, and the helpers read an invented
  `(PurgeReasonModel)0`. Both now read `purgeReason: null` as `null`.
  - **Migrating:** rebuild against 0.18.0 (the signatures changed), and add
    a null check where code reads `PurgeReason` as a value. A response that
    omits the key also reads as `null`; the API always sends it.
  - The helpers no longer swallow other nulls a model can't hold. Polling
    retries such a response as a transient failure, and webhooks reject it
    as `InvalidBody`.
- Generated multipart calls (FileTag, resume, templates, the document
  routes) name a stream that is not a `FileStream` `document.<ext>`, from its
  bytes, instead of `no_file_name_provided`.

### Every language

- **`submitDocument`** (`submit_document` in Python, `SubmitDocumentAsync` in
  C#) submits a document exactly as `processDocument` does and returns the
  accepted result without polling, so you can save `meta.correlationId`
  first and read the result later with the generated result call. It takes
  `processDocument`'s options minus the polling knobs (C#, Java and PHP reuse
  `ProcessDocumentOptions` and ignore them; TypeScript adds
  `SubmitDocumentOptions`). C# takes a `GeminaDocumentSource` only: wrap a
  stream with `GeminaDocumentSource.FromStream`.
  - The API's failure envelope raises the processing error, with any HTTP
    status and with or without `meta`. Any other non-2xx raises the
    generated client's HTTP error, with its status and headers. A 2xx body
    that can't be read as a result, or a non-final one without a
    correlation id, raises the malformed-response error.
  - Its mapping is stricter than `processDocument`'s, so the two can raise
    different errors for the same response; each README gives the case.
  - Rules: `docs/HELPER_CONTRACT.md` §2; tests: §4 #9.
- **Errors carry the response.** The SDK's errors have the HTTP status and
  the body exactly as received: `httpStatus` / `responseBody` (Python
  `http_status` / `response_body`, C# `HttpStatus` / `ResponseBody`, Java and
  PHP `getHttpStatus()` / `getResponseBody()`). `submitDocument` sets them on
  the errors it raises from a response; elsewhere they are empty. For a
  non-2xx, C#'s processing exception also has the `ApiException`, with the
  response's headers, as its `InnerException`, and Python's error has it as
  `__cause__`. The
  processing error's result still has each error's `error_code` and
  `description` and the correlation id, so a `CONFLICT_ERROR` 409 can be told
  from a 500 with the same id.
- **File names:** ordinary names (any letters and digits, spaces and
  `. - _ ( ) , ' & + # [ ] ;`) now arrive exactly as given in every SDK. A
  name with `"`, `\` or a control character is sent as each HTTP library
  encodes it, and may not arrive unchanged.
- **Templates** pick their conversion by the file name's extension, on the
  server. Pass a file whose name has its real extension; an anonymous or
  extensionless input can still fail in every language. Each README says so.

### TypeScript

- `processDocument` read an HTTP error's body (on the submit and on each
  poll) from a clone, leaving the original unread. With node-fetch as
  `fetchApi`, a large body (a 455 KB 422, say) filled the original's buffer
  and the call never finished. The body is now read once; the
  `ResponseError` is the same object, and its `response` is a buffered
  standard Fetch `Response` with the same status, statusText, headers
  object, final URL and body. A fetch library's own extras on its response
  (node-fetch's `buffer()` or Node-stream body) are not carried over.
  `submitDocument` reads its responses the same way.

### Python

- Generated WebP uploads (FileTag, resume, templates, the document routes)
  went out as `application/octet-stream`: Python 3.12 has `.webp` only as a
  non-strict MIME type. The SDK now registers the API's whole format table
  with `mimetypes` (PDF, PNG, JPEG, GIF, WebP, HEIC with `.hif`, HEIF, AVIF),
  not just HEIC/HEIF/AVIF.

### C#

- Resume with no file (`ResumeTutorialRequest*`, sync and async) sent an
  empty multipart body that the API refuses with a 400. It now goes out with
  no body.
- Generated file parts went out as `application/octet-stream`. They now get
  the file's type, from its bytes when they are recognised, else its
  extension.
- Non-ASCII file names were stored garbled (as `=?utf-8?B?…?=`), on
  `ProcessDocumentAsync`, `client.FileTag` and the generated calls. RestSharp
  now also writes `filename*`, which the API reads.
- The `ApiException` from `ProcessDocumentAsync`'s file submit and from its
  polling now carries the response headers (`Retry-After` on a 429, say), as
  the generated calls' do.

### Java

- A non-ASCII file name failed before upload with `IllegalArgumentException:
  Unexpected char … in Content-Disposition value`, on `processDocument`,
  `fileTag()`, templates and the other generated uploads. It is now sent as
  UTF-8. Java reads file names in the platform's charset, so non-ASCII names
  need a UTF-8 locale.
- Resume with no file (`documents().resumeTutorialRequest(id, null)`) failed
  with `IllegalStateException: Multipart body must have at least one part`.
  It now sends an empty form.
- A part's type comes from the name's final extension, looked up first in
  the API's format table and only then in the JDK. Before, a `#` in a name
  (`Invoice #3.png`) gave `application/octet-stream`, and HEIC, HEIF, AVIF
  and `.hif` relied on the JDK. A custom `FileNameMap` no longer applies to
  the table's extensions.
- These fixes are in `GeminaApiClient`, the default client. A plain
  generated `ApiClient` passed to `GeminaClient(ApiClient)` keeps the
  generated behaviour.

### PHP

- A symlink was uploaded under its target's name and as
  `application/octet-stream`, on FileTag, resume, templates and the other
  generated uploads. The part now has the link's own name and its
  extension's type; the bytes still come from the target. A raw `fopen()`
  resource keeps Guzzle's handling.
- Part types follow the API's format table in `processDocument` and the
  generated uploads: `.hif` is `image/heic`, and `.heic`, `.heif` and `.avif`
  are typed on guzzlehttp/psr7 1.x too. A file named `0` keeps its name.
- `TemplatesApi` failed to load: the queued template operations collided
  with the promise methods. They are now `generateTemplateQueued()` and
  `generateTemplateFromUrlQueued()`.
- New: `GeminaClient::sendRaw($request)` sends a request built by a generated
  `...Request()` method and returns the response exactly as sent, whatever
  its status; a 3xx is returned, not followed. Use it when you need a body
  unchanged: the models read `values: {}` back as `[]`.
- `processDocument` now honours the `Configuration`'s client certificate,
  private key and debug settings, as the generated calls do.

### Not changed, known

- Direct generated calls to `/requests`, `/requests/user`, `/uploads` and
  `/uploads/user` still encode extraction-type lists wrongly in TypeScript,
  Python, C# and PHP (Phase 3 of the multipart plan). The helpers are right.
- No public `waitForResult` yet: the polling loops still differ on unknown
  statuses (C# and PHP stop on any status other than `pending`/`in_process`)
  and PHP's timeout counts only its sleeps. A follow-up aligns them.
- C#: the generated `OAuthAuthenticator` sends the token without `Bearer `
  when a retry policy resends a request. The SDK's session-token path
  doesn't use it. Follow-up.
- TypeScript: a `File` or `Blob` from another window (a same-origin iframe)
  fails the helpers' `instanceof` checks. Follow-up.

## v0.17.2 — 2026-11-29

File uploads with more than one extraction type, Java upload options, and URL
uploads. No new API surface.

- TypeScript and Python: a file upload through `processDocument` /
  `process_document` with two or more extraction types no longer fails with a
  422. Each type is now sent as its own multipart part;
  before, the types were joined into one comma-separated value. Python also
  sends booleans as `true` / `false`. Direct calls to the generated upload
  methods still join the types.
- Java: file uploads with a model type or a template id were rejected with a
  422, because both were sent JSON-quoted (`"velox"`). Every form value is now
  a plain-text part, booleans included. `processDocument` and
  `documents().createDocumentProcessingRequest*` now send a correct form
  through a plain generated `ApiClient` given to `GeminaClient(ApiClient)` or
  `documents().setApiClient(...)`, and keep that client's base URL,
  `setCustomBaseUrl`, API key, default headers, cookies, request tags, file
  part and OkHttp interceptors. A `buildCall` override on such a client is
  not kept (extend `GeminaApiClient` for that), and a client with its own
  non-multipart form writer is sent as it builds it. The other document file
  routes still need a `GeminaApiClient` when called directly.
- URL uploads, every language: the API rejected them with "external_id is
  required", because it read only `external_id` while every SDK sends
  `externalId`. Fixed on the server, with no SDK change (gemina-api-v2
  22152594, merged in a83f756d, in production since 2026-11-29). The API's
  reported version stays 1.12.0.
- READMEs: the quickstarts request two types and pick each result by
  `meta.extractionType`, since results come back in no fixed order. They
  handle missing values, and the URL examples use a real public sample
  invoice.
- TypeScript: `unwrapWebhook`'s `body` parameter is typed
  `string | ArrayBufferLike | ArrayBufferView`, so a `SharedArrayBuffer`
  (which the helper has always read) also type-checks with the ES2024
  library types. No change at run time.

## v0.17.1 — 2026-11-21

Webhook helper fixes. No new API surface beyond the reason constants.

- A webhook body that is neither bytes nor text, such as an already parsed
  object or a number, now fails with `invalid_body`. Before, Python and
  TypeScript could leak a native error or read it as other bytes. PHP's
  `unwrap` now accepts any type for the body and checks it itself.
- Header names and values that are not text are now skipped. Before, Python
  and TypeScript turned them into text, so `None` or a number could make a
  header ambiguous, and an integer value could pass as a header. A header
  given only as a number is now `missing_header`.
- The clock and the tolerance must be numbers. Text such as `"300"`, a
  boolean or `None` now rejects the delivery with
  `timestamp_out_of_tolerance` (Python), and a PHP clock that returns
  anything but an int or a float does the same instead of reading as 0.
- TypeScript: `GeminaWebhookVerificationError` carries the underlying error
  as `cause` when there is one, and `data` is `null`, not `undefined`, when
  the body has no `data`.
- New: the reason names as `GeminaWebhookVerificationReason`, a `Literal`
  type in Python and a class of constants in C#, Java and PHP (TypeScript
  already exports the type).
- Java: when the platform has no HMAC-SHA256, the error says so instead of
  blaming the signing secret. The reason is still `invalid_secret`.

## v0.17.0 — 2026-11-21

Spec snapshot `gemina-1.12.0.json`.

- **Webhooks.** `unwrapWebhook` (idiomatic name per language) verifies a
  delivery's signature and timestamp per Standard Webhooks v1 and returns a
  typed event. New error: `GeminaWebhookVerificationError` (`...Exception` in
  C#, Java and PHP) with a `reason`. See "Receiving webhooks" in each README.
- New generated models: `ExtractionCompletedEvent`, `ExtractionCompletedEventData`,
  `WebhookTestEvent`, `WebhookTestEventData`.
- New generated API group `webhooks` for managing endpoints, exposed on
  `GeminaClient`. These routes need your account-login token, not an API key
  and not a retrieval session token.
- A delivery-log event (`WebhookEventOutDTO`) has `manual`: true for a test
  event or a resend, which is sent once and never retried. The API added it
  without raising `info.version`, so `gemina-1.12.0.json` was frozen again.
- An enum value the API adds later no longer fails a whole result. It reads
  as the unknown member: `UNKNOWN_DEFAULT_OPEN_API` in Python and Java,
  `'unknown_default_open_api'` in PHP, `UnknownDefaultOpenApi` in C#;
  TypeScript passes the string through as sent. This applies to polling
  results as well as webhooks. A value that is not a string is still
  refused, except in TypeScript, whose generated models check no field's
  JSON type and return it as sent (docs/HELPER_CONTRACT.md, section 6).
- No breaking changes.

NuGet uses GitHub trusted publishing. The Release workflow can recover only the
NuGet package from an existing immutable tag, without republishing other
registries. Normal version tags still release all six artifacts together.

## v0.16.1 — 2026-11-03

- npm tag releases use GitHub trusted publishing instead of a saved npm
  token. Account 2FA and a publisher for each package are required; existing
  release tags remain unchanged.

Fix Maven Central release bundling with Maven 3.10 by updating the official
Central publishing plugin to 0.12.0. The existing v0.16.0 tag remains unchanged.

## v0.16.0 — 2026-11-02

Chat can display suggested questions. Suggestions, typed messages and Enter use
one send path. Optional `onRequestStarted`, `onAnswer` and `onRequestFailed`
callbacks let the embedding app observe the request lifecycle without DOM hooks.
Repeated clicks are blocked while a request is pending.

Clients are regenerated from API spec **1.11.0**. This includes saved FileTag
results and download renewal, optional FileTag upload references, handoff expiry
metadata, built-in template identification, retrieval filter additions and the
payment method update endpoint introduced since the previous SDK snapshot.

## v0.15.0 — 2026-09-06

**Add extraction types to a document Gemina already stores — no re-upload.**
Regenerated from API spec **1.7.0**, which adds the `add_document_extractions`
operation (`POST /api/v1/documents/{documentId}/extractions`): run more
extraction types on a document you uploaded earlier — via `process_document`,
FileTag, or an MCP tool — addressed by its id, reusing the stored file. It is
billed per added type exactly like an upload, and the response carries the
document's owning `pollCorrelationId` (plus a `Location` header when the new
extractions are still running), so you poll it exactly as after an upload. New
generated models: `AddExtractionsInDTO`, `DocumentAddExtractionsOutDTO` and
`DocumentAddExtractionsMetaOutDTO`.

**New `add_extractions_and_wait` helper in every SDK** (`addExtractionsAndWait`
in TypeScript, Java and PHP; `AddExtractionsAndWaitAsync` in C#) — the add-on twin of
`process_document`: it calls the new operation and then blocks on the same
poll-until-terminal loop the upload helper uses, returning the typed terminal
result. It takes the same per-extraction options (`template_id`, `model_type`,
`thinking`, `evaluation`, `correction`, `include_coordinates`) and polling
knobs; the upload-only external-id / end-user-id options do not apply. A
rejected add-on request is never retried and surfaces as the SDK's usual API
error (404 unknown document, 409 a requested type already exists, 410 content
purged, 422 `custom_template` without a template, 429 out of credits / over quota).

## v0.14.0 — 2026-08-17

**"Hide empty columns" in `<GeminaVerification>`.** A second switch in the
footer, beside the confidence one, that hides the table columns that are blank
in every row — every row of that table as it stands right now, so rows you
added count and rows you removed don't. Every line-items table we measured
declares 19 columns and leaves 5 to 16 of them blank in every single row, so a
reviewer scrolls a 19-column grid sideways to check 8 values. With the switch
on, that table reads as 8 columns.

Unlike the confidence filter it has **no prerequisite** — no `evaluation` at
upload, nothing to enable; it reads the extraction the component already holds.
It is off by default, it resets when a different extraction loads, and — like
the first filter — it never changes what gets submitted: a hidden column is
submitted exactly as it would have been on screen.

A column hides only when every cell in it is blank, no cell in it was typed
into this session, and none carries a validation error. A table with no
extracted rows hides nothing (an empty table is one the reviewer is still
filling in), and a table never hides *all* of its columns — the document-eye
button, the confidence dot and *Remove line* are cells of the row, so emptying
a grid would take them down with it. The count is stated per table
(`11 columns hidden — blank in every row`) rather than in the footer, because
`Showing X of Y` counts review *units* and a column is not one.

**Row editing stays on while columns are hidden**, which is the opposite of the
confidence filter. That one disables it because hiding rows makes the numbers
on screen stop being the numbers being edited; hiding columns leaves every row
where it was, so the rationale does not transfer. The accepted cost is that a
line added while filtering has no input for the hidden columns, and the table
says so beside *Add line* instead of locking the button.

The two filters are independent: emptiness is computed over the whole row plan,
including rows the confidence filter is hiding, so neither switch moves what
the other shows.

## v0.13.3 — 2026-08-16

Documentation only — no code changed in any artifact. Registry pages render
the README from the published package, so the docs written after v0.13.2
could not reach npm, PyPI, NuGet, Maven Central or Packagist without a
release.

What those READMEs gained: the whole of `<GeminaVerification>` in
`@gemina/elements` — what the reviewer sees, the confidence filter and the
`evaluation` prerequisite behind it, row editing, the theming variables, RTL
— and, in all five language SDKs, a *Human verification* section covering
`extractionIds`-scoped tokens and how to read the corrections back
(`verifiedValues` / `verifiedDiff`).

## v0.13.2 — 2026-08-16

Fixes from an external review of the confidence filter, each with a test that
fails without it:

- Planned tables are now matched with the same pointer rule the renderer uses.
  A server pointer of `/line_items` against a payload pointer of `/lineItems`
  silently matched nothing, so no row ever hid and no error was raised.
- Filtering entity cards no longer renumbers them. A hidden first card used to
  shift every following card's heading, React key, and accessible name while
  the inputs still edited the original field.
- Added the two states the design called for and the implementation had
  skipped: the whole-form all-clear (`Nothing needs review — all N fields
  scored high.`) and the section note explaining that row editing is off while
  filtering.

## v0.13.1 — 2026-08-16

Self-review fixes for the confidence filter: `unmatched` bindings and promoted
empty tables are counted as review units, so `Showing X of Y` can no longer
disagree with what's on screen; the footer wraps at 320px under RTL.

## v0.13.0 — 2026-08-16

**Confidence filter in `<GeminaVerification>`.** A switch — *Hide
high-confidence fields* — that hides everything the model already scored
`high`, so a reviewer sees only what needs a decision. On a 169-row invoice
that is 169 rows down to 7.

It appears only when the extraction carries confidence scores (upload with
`evaluation` enabled), is off by default, and never changes what gets
submitted. Only an explicit `high` hides: unscored, low, medium and unknown
always stay, as do fields you edited, fields with validation errors, and rows
you added. Row editing is disabled while filtering, because the row numbers on
screen would no longer be the row numbers being edited.

## v0.12.0 — 2026-08-16

Regenerated from API spec **1.6.2**. Every extraction read surface gains:

- `verifiedValues` — the same payload as `values`, from the same serializer,
  with the reviewer's stored corrections merged in. Switching payloads is a
  one-key change for clients.
- `verifiedDiff` — the typed change list (`VerifiedDiffEntry`), each entry
  carrying a pointer that resolves against both payloads.
- `meta.validated`, carried forward from wave 2.

`meta.verifiedFields` is gone. It only ever existed in API 1.6.1, which was
never frozen into a spec, so no generated SDK exposed it — not a break for any
released client.

## v0.11.0 — 2026-08-15

Verification UX wave 2, CSS-only in `@gemina/elements`:

- The document pane keeps its physical position under RTL. It is content, not
  chrome, and since `dir="auto"` flips per document the image used to jump
  sides between rows. This also fixes the RTL magnifier, whose inner layer
  inherited direction and landed a constant 704px off-target — Hebrew users
  saw an empty loupe.
- Line-item tables get sticky column headers, on a bounded scrollport on the
  table wrapper. The form gained its own stacking context so a stuck header
  can never paint over the document image in stacked mode.

## v0.10.0 — 2026-08-15

Generated from the frozen **1.6.0** spec. Verification UI fixes, plus
row-mutable taxes tables and typed custom-template tables.

## v0.9.0 — 2026-08-14

**Typed verification contract and row editing** — the feature half of a
two-tag release (see v0.8.0 for why it was split).

- Typed inputs with blocking validation and messages that name the fix.
- Enum selects that preserve an off-roster extracted value rather than
  discarding it.
- Add and remove line items, with a `rowSources` alignment so an insert scores
  `missing` and a delete scores `extra` without cascading a false correction
  onto every row below.
- Low-confidence row markers; the field descriptions the backend already
  publishes; portalled tooltips replacing every `title=`.
- Magnifier loupe fixes (border skew, off-image clamp).

`@gemina/elements` now requires `@gemina/sdk ^0.8.0`: on the older converter,
`validationFields` and `rowMutableTables` are dropped at the client boundary
and every typed feature above would have shipped inert.

## v0.8.0 — 2026-08-14

Regenerated from API **1.5.0**: the typed validation contract reaches all five
SDKs. `ValidationSchemaModel` now keeps `validationFields` and
`rowMutableTables`, and `ExtractionValidationInDTO` emits `rowSources`.

`@gemina/elements` 0.8.0 is a deliberate no-op republish of 0.7.0 — publishing
the new typed UI against the old converter would have produced a public
version with every typed feature dead and nothing failing anywhere.

## v0.7.0 — 2026-08-13

**`<GeminaVerification>`** — a human-in-the-loop review step for one
extraction, in `@gemina/elements`. The document (zoomable, with per-field
location flashes driven by extraction coordinates) beside every extracted
field as an editable input; the reviewer confirms or corrects, submits once
behind a confirm-final dialog, and the corrections go to Gemina's accuracy
scoring and to the host's `onComplete`.

Ships with the full edge-state contract (purged, out of scope, incomplete,
session expiry with one silent retry, 409-on-resubmission), theming and RTL,
silent image-URL refresh, and a manual demo page.

## v0.6.0 and earlier

Chat widget, retrieval and chat-history endpoints, extraction-cost endpoints,
and the initial generated clients. See `git log` between the `v*` tags.
