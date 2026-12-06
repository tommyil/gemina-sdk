# README template for the per-language SDK docs

Each `sdks/<lang>/README.md` instantiates this outline **in this order**, with
runnable code samples in its language. These files are also served by the
Gemina console docs (SDK toggle), so they must stand alone: no repo-relative
links, no build instructions for this monorepo. Tone: plain, direct, no
marketing fluff. Every code sample must actually work against the live API.

---

# Gemina <Language> SDK

One-paragraph pitch: official <language> client for the Gemina API — invoice
OCR and document intelligence: upload documents, get typed structured data
back, then search, aggregate, and chat over everything you've processed.

## Install

Registry one-liner (`npm i @gemina/sdk`, `pip install gemina`,
`dotnet add package Gemina.Sdk`, Maven `<dependency>` block,
`composer require gemina/sdk`). Minimum runtime versions.

## Authenticate

- API key from the [Gemina Console](https://console.gemina.co) → sent as
  `X-API-Key` (the client handles the header).
- Never ship the API key in browser/mobile code. For browser embedding, mint
  short-lived session tokens server-side (`POST /v1/sessions/token`) — link to
  the Document Intelligence guide.

## Quickstart — process an invoice in one call

The headline sample: construct `GeminaClient`, call
`processDocument(file, [invoice_headers])`, print supplier name / total /
date from the typed result. MUST use the async submit+poll helper — this is
the promoted path; explain in one sentence that it submits, polls with
backoff, and returns the final result.

Follow with the URL variant (one short sample).

## What you get back

Short walk of `DocumentProcessingResultOutDTO`: `status`
(`success | partial | empty | failed`), `data.extractions` keyed by
extraction type, `meta.documentId` / `meta.correlationId`. Table of the
extraction types (`ocr`, `invoice_headers`, `invoice_line_items`,
`document_details_hebrew`, `document_line_items_hebrew`, `custom_template`,
`filetag`).

## Search & aggregate your documents

`retrieval` group: `retrieval_query` (natural-language + filters),
`retrieval_aggregate`, `retrieval_status`. One runnable sample each for
query + aggregate; mention results carry citations back to documents.

Advanced filtering + match highlights: beyond the promoted `filters`,
`structured_filters` filters on *any* structured field (`op` ∈
eq/neq/gt/lt/contains/exists, max 8), and each result exposes the line-item
snippet that made it match via `matchedChunks`. `retrieval_fields` lists the
filterable structured field names per document type (names only, never
values) for building a field picker from real data. One short sample.

## Chat with your documents

`chat` group: `chat_query` sample, `answer` + `confident` + citations.
Note: requires a plan with Document Intelligence enabled — link to pricing,
mention 402/403 otherwise.

Multi-turn conversations (memory): a `conversation()` helper threads the
server-issued `sessionId` across turns so follow-ups keep context — `send`
per turn, a `sessionId` accessor, `reset` (forget locally), `delete` (end
server-side). Mention a conversation expires after 24h idle: the next `send`
then surfaces the API's `404 CHAT_SESSION_NOT_FOUND` (no auto-retry — call
`reset` and resend). One-shot `chat_query` with an explicit `sessionId`
stays available. One short sample.

## Session tokens (browser embedding)

Server-side sample: mint a token with the SDK
(`sessions` group / `mint_retrieval_token`), hand it to your frontend;
never the API key. Mention `@gemina/elements` for a drop-in chat UI (npm).

## Human verification in the browser

`@gemina/elements`' `<GeminaVerification>` widget, and the API behind it:

- Mint sample with `extractionIds` scope (up to 10 — an empty list is
  rejected, not widened). State the shared responsibility: the host endpoint
  authorizes the end-user against those ids.
- `evaluation` at upload is what produces per-field confidence and the
  reviewer's "hide high-confidence" filter.
- **How you get the result** — the question integrators actually ask. A
  `get_document_extraction` sample reading `meta.validated`, `values`,
  `verifiedValues` and `verifiedDiff` (statuses `corrected`/`added`/`removed`,
  pointers resolving against both payloads). Say plainly that the server read
  is the source of truth and the widget's browser callback is best-effort.
- One-shot per extraction (409 on resubmission).
- Server-side submit sample (`documents` group /
  `validate_document_extraction`) for hosts using their own review UI.

## Receiving webhooks

[2 sentences: what a webhook is here, and that the Webhooks page of the console is where the endpoint and its signing secret come from. The full first paragraph also covers polling as the safety net and add-on requests, tracked by their `newExtractionIds`.]
[One line above the sample: what the sample needs besides the package and the exact command that starts it, with `GEMINA_WEBHOOK_SECRET` set in that command. The sample refuses to start without the secret (PHP: logs one line and answers 500).]
[One code sample: a minimal HTTP handler in the language's most common framework that reads the RAW body up to a size limit, calls the helper, stores the event under its id, and only then answers 200. Storing must be "complete, and only if absent": a repeat is stored once, and a half-written event is never left where a retry would find it. A failure to store answers 500. No undefined functions: the sample runs as printed.]
[One paragraph below the sample: what the step that works through the inbox does.]
[Five bullets: pass the raw body; answer within 15 seconds; a webhook can arrive twice; the result may be left out, and which credential fetches it; managing endpoints needs the account-login JWT.]
[Then "Adding an endpoint for one API key": one line saying the filter fields arrive in 0.20.0 and an account can have up to 10 endpoints; one sample that creates an endpoint with `scope: "selected"`, one key id and `includeConnectedApps` off, through the session-token client (C#: named arguments); then bullets: always send `scope`, also "all" (a create without it is refused with 409 once the account has an endpoint); `apiKeyIds` takes a key's id; the secret comes back once; what an SDK older than 0.20.0 does with the sample in this language; the `no_active_keys` reason and a fallback for later values.]

## Going deeper

- Full generated API surface via the group accessors (`client.documents`,
  `client.templates`, …) — one sample (e.g. list documents).
- Submit without waiting: `submitDocument`, save `meta.correlationId`, read
  the result later; one sample.
- **Waiting on a saved request and on search readiness**, one item in the
  README's own Going-deeper style (a bold lead, or a `###` where every item
  is one), right after "Submit without waiting", in this order:
  `waitForProcessingResult` (one sentence: polls as `processDocument` does,
  deadline from the call, submits nothing; one-line sample);
  `waitForIndexingReady` (one paragraph: what it waits for, upload with
  `endUserId` and leave it out of the wait only under a session token pinned
  to that end user, one rate-limited retrieval query per attempt, a pair
  matching nothing waits until the timeout; a try/catch sample on the
  indexing error); one sentence on each `reason` (`unavailable` is readiness
  failing for that scope, while a search over results already indexed may
  still work).
- Polling knobs: `timeoutSeconds`, `initialIntervalSeconds`,
  `maxIntervalSeconds`; `GeminaTimeoutError` carries `correlationId` so you
  can resume with `waitForProcessingResult`.
- Error handling: `GeminaProcessingError` (terminal `failed` with `errors`),
  transport errors pass through; show one try/catch sample.
- Custom base URL (self-hosted / staging).

## Requirements & support

Runtime version floor; docs link (https://www.gemina.co/docs); issues →
https://github.com/tommyil/gemina-sdk/issues; email support@gemina.co.
