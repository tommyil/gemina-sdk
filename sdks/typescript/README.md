# Gemina TypeScript SDK

The official TypeScript/JavaScript client for the [Gemina API](https://gemina.co) — invoice OCR and document intelligence. Upload invoices and financial documents, get typed structured data back, then search, aggregate, and chat over everything you've processed. Works in Node.js (18+) and the browser, with zero runtime dependencies (native `fetch`).

## Install

```bash
npm i @gemina/sdk
```

Requires Node.js >= 18 (or any modern browser). Ships ESM and CommonJS builds with full type declarations.

## Authenticate

Get an API key from the [Gemina Console](https://console.gemina.co). The client sends it as the `X-API-Key` header on every request:

```ts
import { GeminaClient } from "@gemina/sdk";

const client = new GeminaClient(process.env.GEMINA_API_KEY!);
```

Never ship the API key in browser or mobile code. For browser embedding, mint short-lived session tokens server-side (`POST /v1/sessions/token`) and use `GeminaClient.withSessionToken(...)` — see [Session tokens](#session-tokens-browser-embedding) below and the Document Intelligence guide in the [docs](https://www.gemina.co/docs).

## Quickstart — process an invoice in one call

`processDocument` submits the document through the async endpoint, polls with exponential backoff until processing completes, and returns the final typed result — one call, no manual polling:

```ts
// Process a document with Gemina and print the result.
import { readFile } from "node:fs/promises";
import { GeminaClient, GeminaProcessingError, GeminaTimeoutError, ResponseError } from "@gemina/sdk";

async function main(): Promise<void> {
  const apiKey = process.env.GEMINA_API_KEY;
  if (!apiKey) return fail("Set GEMINA_API_KEY to your Gemina API key.");
  const client = new GeminaClient(apiKey);
  // Node: wrap the file's bytes in a Blob. In the browser, pass a File from an
  // <input type="file"> directly.
  const file = new Blob([new Uint8Array(await readFile("invoice.pdf"))], { type: "application/pdf" });
  const result = await client.processDocument(file, ["invoice_headers", "invoice_line_items"]);
  console.log(JSON.stringify(result, null, 2));
}

// Prints why the run stopped; the run then exits with 1.
function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

// The descriptions in a body's errors, one per line.
function descriptions(body: unknown): string {
  const errors = typeof body === "object" && body !== null && "errors" in body ? body.errors : [];
  return Array.isArray(errors) ? errors.map((item) => item?.description).filter(Boolean).join("\n") : "";
}

main().catch(async (error: unknown) => {
  if (error instanceof ResponseError) { // Gemina refused the request: print why
    const body: unknown = await error.response.json().catch(() => undefined); // not JSON: no body
    fail(descriptions(body) || `HTTP ${error.response.status}`);
  } else if (error instanceof GeminaProcessingError) { // Gemina couldn't read the document
    fail(descriptions(error.result) || error.message);
  } else if (error instanceof GeminaTimeoutError) { // no result within the SDK's wait
    fail(error.message);
  } else {
    throw error;
  }
});
```

The document is stored under the name of the `File` you pass. A bare `Blob` has none: on runtimes with a global `File` (browsers, Node 20 and later), the SDK names it `document.<ext>` when it recognises the format from its bytes; otherwise it is sent unnamed. Ordinary names arrive exactly as given: any letters and digits (Hebrew, Arabic, CJK, accents), spaces and `. - _ ( ) , ' & + # [ ] ;`. A name with `"`, `\` or a control character is sent as `FormData` encodes it, and may not arrive unchanged.

Processing a document by URL works the same way — pass `{ url }` instead of a file:

```ts
import { GeminaClient } from "@gemina/sdk";

const client = new GeminaClient(process.env.GEMINA_API_KEY!);
const result = await client.processDocument(
  { url: "https://api.gemina.co/api/v1/users/tutorial-samples/invoice/2/sample-invoice-1.png" },
  ["invoice_headers", "invoice_line_items"],
);
console.log("status:", result.status); // read result.data.extractions as above
```

## What you get back

`processDocument` resolves to a `DocumentProcessingResultOutDTO`:

- `status` — `"success" | "partial" | "empty" | "failed"`. `partial` and `empty` still resolve (they carry usable data/meta); `failed` throws a `GeminaProcessingError` instead.
- `data.extractions` — one entry per requested extraction type, in no fixed order (find the one you want by `meta.extractionType`). Each entry has `meta.extractionType`, its own `status`, and `values` — the extracted payload. For `invoice_headers`, `values` fields (e.g. `vendorName`, `invoiceNumber`, `invoiceDate`, `totalAmount`, `currency`) are each `{ value, coordinates, confidence }` or `null` when not found.
- `meta.documentId` — the stored document's ID (use it with `client.documents`).
- `meta.correlationId` — the async processing correlation ID.

To print a few fields instead of the whole result, call `printInvoice(result)` in place of the `console.log`:

```ts
import type { DocumentProcessingResultOutDTO } from "@gemina/sdk";

function printInvoice(result: DocumentProcessingResultOutDTO): void {
  // One entry per requested type, in no fixed order: pick each by its type.
  const extractions = result.data?.extractions ?? [];
  const header = extractions.find((e) => e.meta.extractionType === "invoice_headers");
  const lineItems = extractions.find((e) => e.meta.extractionType === "invoice_line_items");

  // `result.status` is the document's outcome. Any extraction's `values` can be
  // null when that type found nothing, and any single field can be null, so
  // guard each one.
  const fields = header?.values;
  console.log("status:", result.status);
  console.log("supplier:", fields?.vendorName?.value ?? "not found");
  console.log("total:", fields?.totalAmount?.value ?? "not found", fields?.currency?.value ?? "");
  console.log("date:", fields?.invoiceDate?.value ?? "not found");
  // The line-item list is under `line_items` (snake_case, unlike the header fields).
  console.log("line items:", lineItems?.values?.line_items?.length ?? "unavailable");
}
```

Extraction types (`UploadExtractionTypeEnum`) — note `filetag` is not one of
them: FileTag has its own endpoints (`client.fileTag`), and the upload endpoints
reject it.

| Type | What it extracts |
|------|------------------|
| `ocr` | Raw OCR text |
| `invoice_headers` | Invoice header fields (vendor, buyer, dates, amounts, taxes) |
| `invoice_line_items` | Invoice line items |
| `document_details_hebrew` | Hebrew document details |
| `document_line_items_hebrew` | Hebrew document line items |
| `custom_template` | Fields defined by your custom template (pass `templateId`) |

**Values added to the API later.** An enum value this version of the SDK does not know yet (a new `modelType` or `status`, say) does not fail the response: the field holds the string as it was sent, outside the union its type names. This holds for polling results and for webhook events alike. The TypeScript SDK does not check the JSON type of any value in a result: a field holds what was sent, also when that is not the type its declaration names (a number where an enum or a string belongs, for one). If you need the types enforced, validate the values yourself. The other Gemina SDKs refuse a value of the wrong kind where an enum belongs.

## Search & aggregate your documents

Everything you process is indexed for retrieval. Use the `retrieval` group to query with natural language plus structured filters — results carry `documentId` / `documentExtractionId` citations back to the underlying documents:

```ts
const { items, meta } = await client.retrieval.retrievalQuery({
  retrievalQueryInDTO: {
    text: "cleaning services invoices from August",
    filters: { totalAmountMin: 1000, currency: "ILS" },
    limit: 10,
  },
});

for (const item of items ?? []) {
  console.log(item.vendorName, item.totalAmount, item.issueDate, item.documentId);
}
console.log(`${meta.count} matches (mode: ${meta.mode})`);
```

Aggregate across your documents with metrics and group-by:

```ts
const { rows } = await client.retrieval.retrievalAggregate({
  retrievalAggregateInDTO: {
    metrics: [{ op: "sum", field: "total_amount" }, { op: "count" }],
    groupBy: ["vendor_name"],
  },
});

for (const row of rows ?? []) {
  console.log(row.group, row.values);
}
```

Check how many of your documents are indexed with `client.retrieval.retrievalStatus()` (returns `{ indexedDocuments }`).

**Advanced filters & match highlights.** Beyond the promoted `filters`, filter on *any* structured field a document has with `structuredFilters` (`op` is one of `eq` / `neq` / `gt` / `lt` / `contains` / `exists`, max 8), and read back the line-item snippet that made a document match via `matchedChunks`:

```ts
const { items } = await client.retrieval.retrievalQuery({
  retrievalQueryInDTO: {
    mode: "hybrid",
    text: "27-inch monitors",
    structuredFilters: [{ path: "position", op: "contains", value: "engineer" }],
  },
});
for (const item of items ?? []) {
  for (const chunk of item.matchedChunks ?? []) {
    console.log(item.documentId, "matched on:", chunk.text);
  }
}
```

Discover which fields you can filter on with `client.retrieval.retrievalFields()` — it returns the structured field names per document type (names only, never values), so you can build a field picker from real data:

```ts
const { fields } = await client.retrieval.retrievalFields();
// -> [{ documentType: "invoice", field: "vendor_name", count: 42 }, ...]
```

## What did an extraction cost?

Credits are charged *after* the result is delivered, so cost is a separate
lookup rather than a field on the extraction response. Ask for one extraction,
or up to 100 at a time:

```ts
const { data } = await client.documents.getExtractionCost({
  documentExtractionId: extractionId,
});
console.log(data.state, data.creditsConsumed);   // "settled"  "2.5"

const bulk = await client.documents.getExtractionCosts({
  ids: [extractionId, otherExtractionId],
});
for (const cost of bulk.data.costs) {
  console.log(cost.extractionId, cost.state, cost.creditsConsumed);
}
```

`state` tells you whether the number is final:

- `settled` — the charge is on record; this is the authoritative number.
- `pending` — billing has not run yet. Retry.
- `not_charged` — billing finished without a charge. This never resolves, so
  don't poll it.

Enterprise accounts are billed in contract dollars: `creditsConsumed` is null
and `costCents` carries the amount. The bulk call silently omits ids you don't
own, so key the response by `extractionId` rather than assuming input order.

## Chat with your documents

Ask free-form questions over everything you've processed. Answers come back with a confidence signal and citations to the source documents:

```ts
const reply = await client.chat.chatQuery({
  chatQueryInDTO: { message: "How much did we spend on cleaning in 2020?" },
});

console.log(reply.answer);
console.log("confident:", reply.confident);
console.log("citations:", reply.citations);
```

Chat requires a plan with Document Intelligence enabled — see [pricing](https://gemina.co/pricing). Without it the API responds `402`/`403`.

**Multi-turn conversations (memory).** For a back-and-forth where follow-ups keep context, use a **conversation** — it threads the server-issued `sessionId` for you:

```ts
const chat = client.conversation();
await chat.send("How much did we spend on cleaning in 2020?");
const follow = await chat.send("And which vendor was most expensive?"); // remembers 2020 / cleaning
console.log(follow.answer, "· session:", chat.sessionId);

await chat.delete(); // end it server-side (or chat.reset() to just forget it locally)
```

A conversation's live context expires after roughly 24h of inactivity; the next `send` then throws the API's `404 CHAT_SESSION_NOT_FOUND` — call `chat.reset()` and resend to continue in a fresh one. The transcript itself is not lost: it stays available in chat history (below) until your data-retention window — or an explicit purge — removes it. One-shot `client.chat.chatQuery({ chatQueryInDTO: { message, sessionId } })` is still available if you'd rather hold the id yourself; every response returns a `sessionId`.

**Markdown answers (API 1.19.0).** An answer is plain text unless you ask for markdown (tables, lists, bold). Ask with `answerFormat` when your client renders markdown:

```ts
const reply = await client.chat.chatQuery({
  chatQueryInDTO: { message: "Total spend per vendor this year, as a table", answerFormat: "markdown" },
});

if (reply.answerFormat === "markdown") {
  renderMarkdown(reply.answer); // your markdown renderer
} else {
  showText(reply.answer);
}
```

Draw `answer` as markdown only when the response's `answerFormat` says `markdown`. Check the response, not what you asked for: it can say `plain` when markdown was asked. A plain answer holds document data as it is, so a `*` or `_` in it is not formatting. The same holds for each message of a transcript (chat history, below): its `answerFormat` is `markdown` or `plain`, and it is not set on user messages and on answers stored before API 1.19.0, which are plain. `client.conversation()` does not set the format, so its answers are plain. For markdown in a multi-turn chat, call `chatQuery` with `answerFormat` and pass the `sessionId` yourself.

Render it safely: an answer quotes your documents. Use a markdown renderer that does not turn raw HTML, images or links from an answer into page elements.

## Chat history

Past conversations are kept as sessions you can list, reread, and purge:

```ts
const listing = await client.chat.listChatSessions({ limit: 20 });
for (const session of listing.sessions) {
  console.log(session.title, "·", session.turnCount, "turns");
}

const transcript = await client.chat.getChatSession({ sessionId: listing.sessions[0].id });
for (const msg of transcript.messages) {
  console.log(`[${msg.role}] ${msg.content}`);
}

await client.chat.purgeChatSession({ sessionId: listing.sessions[0].id });
```

`purgeChatSession` permanently deletes the transcript and the server-side copy of its content — it cannot be undone. Purged sessions vanish from the list; pass `withPurged: true` to see their content-free stubs — title cleared, `purgedAt`/`purgeReason` set; timestamps, `turnCount`, and `endUserId` survive. Transcripts also age out automatically under your account's data-retention setting (each session's `purgeAt` tells you when). Purging requires an API key or a console sign-in — browser session tokens can list and read history, but never purge.

## Session tokens (browser embedding)

To embed search or chat in your own frontend, mint a short-lived session token **server-side** and hand that to the browser — never the API key:

```ts
// Server-side (holds the API key)
const session = await client.sessions.mintRetrievalToken({
  sessionTokenInDTO: { endUserId: "user-42", ttlSeconds: 900 },
});
// -> { token, expiresAt, expiresIn, tokenType }

// Browser (token only)
import { GeminaClient } from "@gemina/sdk";
const browserClient = GeminaClient.withSessionToken(session.token);
const results = await browserClient.retrieval.retrievalQuery({
  retrievalQueryInDTO: { text: "last month's invoices" },
});
```

For a drop-in chat UI, see `@gemina/elements` on npm.

## Human verification in the browser

`@gemina/elements` also ships `<GeminaVerification>`: a drop-in review step that puts the document next to every extracted field, lets a person correct what's wrong, and sends the corrections back to Gemina for accuracy scoring.

Mint the token **scoped to the extraction being reviewed** — an unscoped token that reaches a browser can read every extraction in your account:

```ts
// Server-side (holds the API key)
const session = await client.sessions.mintRetrievalToken({
  sessionTokenInDTO: {
    extractionIds: [extractionId], // up to 10; pins the token to these
    ttlSeconds: 900,
  },
});
```

An empty list is rejected rather than quietly minting a tenant-wide token. Your endpoint must check that the requesting end-user is allowed to see those extractions: Gemina enforces the claim, you decide who gets it.

Upload with `evaluation: true` to give the reviewer per-field confidence scores and the "hide everything already scored high" filter.

**Reading the result back** is one call, and it's the source of truth — the widget's browser callback is best-effort, this isn't:

```ts
const view = await client.documents.getDocumentExtraction({
  documentExtractionId: extractionId,
});

view.meta.validated;   // has a human verified this yet?
view.values;           // what the model extracted
view.verifiedValues;   // same shape, corrections merged in — null until verified
view.verifiedDiff;     // what the reviewer changed
```

`verifiedValues` is deliberately the same shape as `values`, so moving your pipeline from raw to human-verified data is a one-key change. Each `verifiedDiff` entry is `field`, `pointer`, `original`, `verified` and a `status` of `corrected`, `added` or `removed`; the pointer resolves against both payloads, so you can show before and after. All three fields also appear on the results-poll and list surfaces, so a batch job can sweep for `meta.validated` without fetching extractions one by one.

Verification is **one-shot** per extraction — a second submission is rejected with 409. To submit a review from your own UI instead of the widget:

```ts
const summary = await client.documents.validateDocumentExtraction({
  targetDocumentExtractionId: extractionId,
  extractionValidationInDTO: {
    data: {
      // vendor name corrected, total confirmed, no due date on the document
      'label:vendor_name|ptr:/vendor_name/value': 'Corrected Vendor Name',
      'label:total_amount|ptr:/total_amount/value': 212.0,
      'label:due_date|ptr:/due_date/value': null,
    },
  },
});
// summary.data -> per-field comparison against what was extracted
```

Send every field you checked, corrected or confirmed. Fields you leave out are treated as not reviewed: they are not scored and keep their extracted values. Send `null` for a field that is blank on the document or should be removed. Use the keys from the extraction's `view.meta.validationFeedback.validationSchema` unchanged, e.g. `label:vendor_name|ptr:/vendor_name/value` (a key built from the camelCase result names, such as `ptr:/vendorName/value`, matches no field and is scored as missing). Tables (such as `taxes` or line items) are reviewed as a whole: to review one, send every cell of every row you keep; to add or delete rows, also send `rowSources` next to `data`. Accuracy is the share of the fields you sent that we got right.

## Receiving webhooks

Gemina can POST to your server each time an extraction request finishes, so you do not have to poll for each result. Keep every request's correlation id all the same: an event is not guaranteed, and if none has arrived 15 minutes after a request was accepted, poll that request. A call that adds extractions to a document you already uploaded is a request of its own. It reports the upload's correlation id and the ids of the extractions it created (`newExtractionIds`): keep both, and count its 15 minutes from when it was accepted. An event for that correlation id covers the addition only when its result holds those extraction ids (in the event, or fetched from `resultPath` when the event left the result out). One that does not may be the upload's own event, arriving late, so keep the addition's check running. A request that asks only for FileTag does not send a webhook when it succeeds: its result comes back in the response. If such a request fails before FileTag has started on the file, a `failed` event can still arrive. Register an endpoint on the Webhooks page of the console; it gives you a signing secret that starts with `whsec_`.

`unwrapWebhook` checks that a delivery was signed with your secret and is recent, then returns a typed event. It does not remember what it has seen: the same delivery verifies again within five minutes, so your own code decides what a repeat is.

The sample needs nothing beyond Node.js 18 or later and this package. Save it as `webhook.mjs` and start it with `GEMINA_WEBHOOK_SECRET=whsec_... node webhook.mjs` (it listens on port 8099; set `PORT` to change that); it does not start without the secret.

```js
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { GeminaWebhookVerificationError, unwrapWebhook } from '@gemina/sdk';

const SECRET = process.env.GEMINA_WEBHOOK_SECRET;
if (!SECRET) {
  console.error("Set GEMINA_WEBHOOK_SECRET to your endpoint's signing secret (whsec_...).");
  process.exit(1);
}
// One inbox per endpoint. Set GEMINA_WEBHOOK_INBOX if another endpoint's receiver starts from this directory.
const INBOX = process.env.GEMINA_WEBHOOK_INBOX ?? 'webhook-inbox';
mkdirSync(INBOX, { recursive: true, mode: 0o700 }); // private: events hold extracted data
const MAX_BODY_BYTES = 2 * 1024 * 1024; // Gemina's bodies stay near 1 MB
const PORT = Number(process.env.PORT ?? 8099);

// Store the event under its id BEFORE answering. Write a private file first, then
// publish it under the event's id. The link fails if that id is already stored,
// and a half-written file never carries the id. Any other failure is thrown.
function store(id, body) {
  const final = join(INBOX, `${id}.json`);
  const partial = join(INBOX, `.${id}.${randomUUID()}.part`);
  try {
    const fd = openSync(partial, 'wx', 0o600);
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(partial, final);
  } catch (error) {
    // EEXIST with the event stored under that name is a repeat of an event you already have.
    if (error.code !== 'EEXIST' || !statSync(final, { throwIfNoEntry: false })?.isFile()) throw error;
  } finally {
    rmSync(partial, { force: true }); // whatever happened, the temporary file goes
  }
}

async function handle(req, res, body) {
  let event;
  try {
    event = await unwrapWebhook(body, req.headers, SECRET); // Node joins a repeated header with ", "
  } catch (error) {
    if (!(error instanceof GeminaWebhookVerificationError)) throw error;
    res.writeHead(400).end();
    return;
  }
  if (event.type === 'extraction.completed') store(event.id, body); // a test event, or a type added later, is not stored
  res.writeHead(200).end();
}

createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/gemina/webhook') {
    res.writeHead(404).end();
    return;
  }
  const chunks = []; // the raw bytes, joined once at the end
  let size = 0;
  req.on('data', (chunk) => {
    if (size > MAX_BODY_BYTES) return; // already answered 413: keep nothing more
    size += chunk.length;
    if (size > MAX_BODY_BYTES) { // anyone can post here: stop before holding more
      chunks.length = 0;
      res.on('finish', () => req.destroy()); // destroying the request first can cut the 413 off
      res.writeHead(413, { Connection: 'close' }).end();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (size > MAX_BODY_BYTES) return;
    handle(req, res, Buffer.concat(chunks)).catch((error) => {
      console.error('Gemina webhook not stored:', error); // not stored. A normal delivery is retried; a test or a resend is not
      res.writeHead(500).end();
    });
  });
}).listen(PORT);
```

The step that works through the inbox reads a stored event and records `data.status`, which is the outcome whatever happens next. If `resultIncluded` is true, it uses whichever of `data.result` and `data.error` is set (it does not choose by whether there is a `documentId`: a stored failure comes in `error` even when a document exists), and in `data.result` it looks at each extraction first: one whose `meta.purgedAt` is set has no values, so it records that extraction's detail as not available, exactly as for a fetched result. If `resultIncluded` is false, it fetches `resultPath` with the API key saved for that correlation id. (An upload made in the console, or by an assistant signed in to your account with no API key, has no such key: its result is read where the request was made, and the worker records `data.status` and moves on.) It then reads the answer in this order. A 202 first: keep the event in the inbox and fetch again after `Retry-After` (its body has the shape of a result, so a worker that looks at the body first would finish the item with nothing in it). Then a body that is a result document: on a 200 it is the result, and on a 4xx or 5xx it is the detail of a `partial` or `failed` event; an extraction in it whose `meta.purgedAt` is set has no values, because its content was deleted, so record that extraction's detail as not available, also on a 200. Then a connection failure, or a 5xx with no result document in it: leave the event in the inbox and try again later, up to a limit you choose. Any other answer, a 401, 403 or 404 or another error body, is about the fetch and not about the request, so it is never stored as the request's error: keep `data.status`, mark the detail as not available, and move on. A fetch returns the document as it is now, not as it was when the event was sent: if extractions were added since, the answer holds them too, and an event of their own may follow. So a worker that already has a result in the stored event keeps that one, and a worker that had no result in the event (it was too large) cannot tell which of the fetched extractions the event was about: it processes what the answer holds and does the work for each `extractionId` once, so a later event, if one comes, repeats nothing. The image and document links inside a result expire: a worker that gets to an event late fetches the result again from `resultPath`, with the same key, only to take fresh links for the extractions it already has. For an upload made in the console or by a signed-in assistant there is no such key, as above: fresh links come from where the request was made. The step that works through the inbox reads only names that end in `.json`: a `.part` file is never an event.

- **Pass the raw body, and limit its size.** Verify the bytes you received. If your framework parses JSON for you, read the raw body first; a parsed and re-encoded body will not verify. Anyone can post to a public URL, and the signature is checked only after the body is read, so stop reading at 2 MB. Gemina's bodies stay near 1 MB.
- **Store first, then answer.** Gemina waits 15 seconds for a 2xx. Save the event, answer, and do slow work afterwards. If you cannot save it, answer with a 5xx: Gemina sends an event again on its retry schedule, up to ten attempts over about three days. A test event, and an event you resent from the Webhooks page, is sent once and is not retried: send it again yourself.
- **Expect repeats.** A delivery can arrive more than once. `event.id` is the same each time, so store each id once. In production use your database or queue: one transaction that inserts the event id and the work to do. The inbox in the sample is there to make it run as printed; it is not a durable queue, and a file can be missing after a power loss.
- **The result may be left out.** When `resultIncluded` is false, the body has no `result` and no `error`. There are two reasons. A result over 1 MB can still be fetched from `resultPath`. A result whose content was already deleted cannot be fetched any more: the event's `status` is all there is. **Which credential fetches it.** `resultPath` answers only the API key that made the upload the correlation id belongs to, also when that key was used through an assistant. Extractions added to that document later keep the upload's correlation id, so the same key fetches them, wherever the addition was made, the console included. The event does not say which key that was, so if you use more than one, save which key it was next to each correlation id when you make the request: its id, or where you keep its secret, never its name, which can repeat and can change. Fetch with that key: a 404 under another key says nothing about the result. Two kinds of upload were not made with one of your API keys, so no API key can fetch them from `resultPath`. An upload made by an assistant that is signed in to your account with no API key: its result is read in that assistant (its `get_extraction_result` tool, with the event's `correlationId`), not by this code. An upload made in the console: read its result in the console. (The REST guide describes fetching with your account login.) For these two, this code records the event's `status` and stops: an error from `resultPath` says nothing about the result, so do not record it as unavailable. **The outcome is the event's `status`. Never take it from the fetch.** The fetch only adds the detail, and what it returns is the document as it is now: if more was extracted from the document after this event, the answer holds that too, and another event may come for it. Read the answer in this order. First, a 202: the document is being processed again, so keep the event and fetch again after the `Retry-After` time. Check the status code before the body, because a 202 has a result-shaped body. Second, a body that is a result document (its `meta` has a `documentId`): with a 200 it is the result, and with a 4xx or 5xx it is the detail of a `partial` or `failed` request, which is served with an error code. Look at each extraction in it before you record what you got: one whose `meta.purgedAt` is set has no values any more, because its content was deleted, and that is true with a 200 as well. Record such an extraction as not available. The same goes for a result that arrived inside the event: one extraction of a document can be deleted while the others stay, and the event then has `resultIncluded: true` with that extraction's `meta.purgedAt` set and no values. Because the answer is the document as it is now, it can hold extractions that a later event may bring again (a later event is not certain): do the work for each `extractionId` once. Third, a connection failure, or a 5xx with no result document in it: try again later, a limited number of times. Anything else (a 401, 403 or 404, or any other error body) is about the fetch, not about your request: this credential cannot fetch it, or the content is gone. Such a body also says `failed`; do not store it as the request's error. Keep the event's `status`, record that the detail is not available, and stop.
- **Managing endpoints from code** uses the `webhooks` group with your account-login token (the one the console signs in with), passed to `GeminaClient.withSessionToken`. An API key does not work, and neither does a retrieval session token from `sessions`.

**Adding an endpoint for one API key.** The filter fields (`scope`, `apiKeyIds`, `includeConnectedApps`) are in this SDK from version 0.20.0. An account can have up to 10 endpoints (`maxEndpoints` on the list), each with its own URL, signing secret and filter. This one receives only the results of requests made with one API key:

```ts
const account = GeminaClient.withSessionToken(process.env.GEMINA_ACCOUNT_TOKEN!); // the account login, not an API key
const endpoint = await account.webhooks.createWebhookEndpoint({
  webhookEndpointCreateInDTO: {
    url: 'https://api.example.com/gemina/webhook-production',
    description: 'Production key only',
    scope: 'selected', // always send scope, also 'all'
    apiKeyIds: ['59400f8f-aabf-45ed-8dfb-382cfd728624'], // the key's id, not the key
    includeConnectedApps: false,
  },
});
// endpoint.secret is returned here and by a rotation only: store it now.
console.log(endpoint.id, endpoint.scope, endpoint.apiKeyIds);
```

- **Always send `scope`, also when it is `"all"`.** A create without `scope` makes an endpoint that listens to everything, and Gemina accepts it only as the account's first endpoint: when the account already has one, it is refused with a 409.
- `apiKeyIds` takes a key's `id`, as the account API's List API Keys route returns it (see the docs), not the key itself; only active keys you created on this account are accepted. Set `includeConnectedApps` to `true` to also receive the results of AI apps signed in to your account. With `"all"`, send no keys and leave `includeConnectedApps` off.
- The signing secret comes back only here and from a rotation: store it now.
- **An SDK older than 0.20.0 has no filter fields.** TypeScript refuses this object at compile time; plain JavaScript drops the three fields without an error. Either way the request carries no `scope`: an account's first endpoint is created listening to everything, and any other create is refused with a 409.
- `disabledReason` has a new value from 0.20.0, `no_active_keys`: every key in a `"selected"` endpoint's filter was revoked and it does not listen to connected apps. Code that maps reasons to text should keep a fallback for a value added later.

## Going deeper

**Full API surface.** The convenience layer sits on top of a complete generated client. Every API group is available on the client as a lazy accessor: `documents`, `retrieval`, `chat`, `templates`, `files`, `fileTag`, `sessions`, `subscriptions`, `billing`. For example, list your stored documents:

```ts
const view = await client.documents.findDocuments({ limit: 10 });
for (const doc of view.data?.documents ?? []) {
  console.log(doc.meta.documentId, doc.meta.filename, doc.meta.createdAt);
}
```

**Templates.** The API picks a template file's conversion by its extension, so pass a `File` whose name ends in the file's real extension (`invoice.pdf`, `scan.png`) to the `client.templates` uploads.

**Submit without waiting.** `submitDocument` takes the same arguments as `processDocument` (minus the polling knobs), submits once and returns the accepted result, so you can save its `meta.correlationId` first and read the result later:

```ts
const accepted = await client.submitDocument(file, ["invoice_headers"]);
const correlationId = accepted.meta.correlationId!; // save it

// Later, from anywhere: status "in_process" until it finishes.
const result = await client.documents.getDocumentProcessingResultByCorrelationId({ correlationId });
```

The API's failure envelope (`status: "failed"` with a list of error objects, any HTTP status, with or without `meta`) throws `GeminaProcessingError`, and any other HTTP error the generated `ResponseError`. `processDocument` reads a failed submit the same way; only its polling keeps its own reading. The SDK's own errors from a submit, in both, also carry `httpStatus` and `responseBody`, the response exactly as received. An accepted (2xx) response whose body breaks off mid-read also throws `ResponseError`, so its status and `Location` header stay readable; the read failure is its `cause`.

**Waiting on a saved request and on search readiness.** `waitForProcessingResult` waits on a correlation ID you saved (from `submitDocument`, or a `GeminaTimeoutError`) and returns the final result. It polls as `processDocument` does, with the same knobs and errors, on a deadline that starts at the call, and submits nothing:

```ts
const result = await client.waitForProcessingResult(correlationId, { timeoutSeconds: 120 });
```

`waitForIndexingReady` waits until search and chat find the documents uploaded with one `externalId` for one end user, and returns the query's `meta`. Upload them with `endUserId`: readiness is reported only for documents uploaded with one. Leave `endUserId` out of the wait only on a client whose session token is pinned to that end user. Each attempt is one retrieval query, which counts against the retrieval rate limit, and a pair that matches no document keeps waiting until the timeout.

```ts
import { GeminaIndexingError } from "@gemina/sdk";

try {
  await client.waitForIndexingReady("invoice-2026-001", { endUserId: "customer-42" });
  // now search or chat over it
} catch (err) {
  if (err instanceof GeminaIndexingError) {
    console.error(err.reason, err.message); // "unavailable", "no_state", "unknown_state" or "timeout"
  } else {
    throw err;
  }
}
```

`reason` is `unavailable` when readiness failed for that scope (a failed extraction, nothing to index, or indexing skipped: it will not become ready, though a search over results already indexed may still work), `no_state` when the query had no end user, `unknown_state` for a state this SDK doesn't know, and `timeout` at the deadline.

**Polling knobs.** `processDocument` accepts `timeoutSeconds` (default 300), `initialIntervalSeconds` (default 2, grows ×1.5 per attempt), and `maxIntervalSeconds` (default 15). Transient poll errors (connection blips, 5xx) are retried automatically on the same schedule — up to 3 in a row — since the document is already submitted. On timeout it throws `GeminaTimeoutError` carrying the `correlationId`, so you can resume with `waitForProcessingResult`:

```ts
import { GeminaTimeoutError } from "@gemina/sdk";

try {
  await client.processDocument(file, ["invoice_headers"], { timeoutSeconds: 60 });
} catch (err) {
  if (err instanceof GeminaTimeoutError) {
    // Still processing: wait again on the correlation ID.
    const result = await client.waitForProcessingResult(err.correlationId);
  }
}
```

**Error handling.** A terminal `failed` status throws `GeminaProcessingError` — its `result.errors` lists the failure details. Transport/HTTP errors from the generated client (`ResponseError`, `FetchError`) pass through unwrapped:

```ts
import { GeminaProcessingError, ResponseError } from "@gemina/sdk";

try {
  const result = await client.processDocument(file, ["invoice_headers"]);
} catch (err) {
  if (err instanceof GeminaProcessingError) {
    console.error("processing failed:", err.result.errors);
  } else if (err instanceof ResponseError) {
    console.error("HTTP error:", err.response.status);
  } else {
    throw err;
  }
}
```

**Custom base URL.** Point the client at a staging or self-hosted deployment via the second constructor argument:

```ts
const staging = new GeminaClient(apiKey, "https://api.staging.gemina.co");
```

## Requirements & support

- Node.js >= 18, or any browser with `fetch` (the SDK has zero runtime dependencies).
- Docs: https://www.gemina.co/docs
- Issues: https://github.com/tommyil/gemina-sdk/issues
- Email: support@gemina.co
