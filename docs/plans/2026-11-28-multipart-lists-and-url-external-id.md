# Multi-type file uploads and URL uploads: fix plan

**Goal:** an SDK user can send a file with two or more extraction types, and a
document by URL, in every language. Today both fail with a 422.

**Why now:** the console's guided API tutorial (batch G) will ship a
ready-to-run example in each SDK. The bills guide sends two extraction types,
and the examples would otherwise teach code that skips the SDK's main helper.
These are customer bugs regardless of the tutorial.

**Repos:** `gemina-sdk` (this repo) and `gemina-api-v2` (one function). The
two tracks are independent until the URL smoke run, which needs the backend
fix on staging.

---

## The three bugs (confirmed 2026-11-28)

Each was reproduced against staging with the **published 0.17.1** packages,
then confirmed independently from the source by Astra (gpt-6.2-astra, high).
Backend references are `origin/main` at `037ef4e`.

### Bug 1: two or more extraction types in a file upload (TypeScript, Python)

`POST /api/v1/documents/requests` declares
`extraction_types: List[UploadExtractionTypeModel] = Form(...)`
(`src/app/components/documents/router.py:346`). FastAPI reads a list form
field with `getlist`, so it needs one `extraction_types` part per value.

- **TypeScript:** `processDocument` passes the list to the generated
  `createDocumentProcessingRequest`, which does
  `formParams.append("extraction_types", list.join(","))`
  (`sdks/typescript/src/helpers.ts:497`,
  `sdks/typescript/src/generated/apis/DocumentApi.ts:504`).
- **Python:** `process_document` passes the list through. The generated
  operation marks it `csv` (`generated/api/document_api.py:997`), and the
  client joins it (`generated/api_client.py:499-502`). Changing only `csv` to
  `multi` is not enough: `generated/rest.py:161` builds a dict
  (`data[k] = v`) and keeps only the last value.
- Staging, both languages, two types:
  `422 {"loc":["body","extraction_types",0],"msg":"Input should be 'ocr', ...","type":"enum"}`.
  One type works, which is why the one-type tests and smokes pass.
- **C#, Java and PHP helpers are correct.** Each builds the multipart body
  itself (`Helpers/DocumentTransport.cs:107-115`,
  `GeminaApiClient.java:44-53`, `GeminaClient.php:453-455`). PHP already has
  the right test (`sdks/php/tests/GeminaClientTest.php:100-126`).
- `config/README.md:43-49` says "typescript-fetch and python are correct".
  That is wrong.

### Bug 2: sending a document by URL (all five SDKs, fixed on the backend)

`/requests/web`, `/uploads/web` and `/requests/user/web` run the policy
dependency `get_external_id_from_any`
(`src/app/components/documents/utils.py:1466-1499`) before anything else. Its
JSON branch reads only `data.get("external_id")`. The spec
(`WebDocumentUploadInDTO.externalId`, `specs/gemina-1.12.0.json:9540`) and all
five SDKs send `externalId`. Every SDK generates an id when the caller omits
one, so **every SDK URL upload fails**, before the URL is fetched.

- The DTO itself accepts both spellings (alias plus `populate_by_name`,
  `dtos.py:27-30`). Only this reader is wrong.
- Staging, TypeScript:
  `{"error_code":"UNPROCESSABLE_ERROR","description":"external_id is required in the request body, form, or query parameter."}`.
- The backend tests validate the DTO directly
  (`tests/unit/test_documents_dtos.py:15-23`), never through the route's
  dependency.

### Bug 3: Java file upload with a model type or template id

The generated Java method puts the `ModelType` enum and the template `UUID`
into the form map as objects. `GeminaApiClient.buildRequestBodyMultipart`
converts list items to text but passes these scalars on unchanged. The
generated part writer then JSON-encodes them, so the server gets
`"velox"` with the quote marks (`GeminaApiClient.java:52-57`,
`generated/ApiClient.java:1581-1596`).

- Found by Astra, then reproduced on staging (Maven Central 0.17.1, two
  types, `modelType(velox)`):
  `422 {"loc":["body","model_type"],"msg":"Input should be 'gemina', ... 'invictus'"}`.
- The same applies to one type, and to every file-based `custom_template`
  upload, which always carries a template id.

### Also found, not in this plan's main track

The **generated** low-level upload methods are broken in C#, Java and PHP
too, for a different reason in each. C# sends CSV (sync) or a JSON list
(async), Java sends the whole JSON list once per item, and PHP sends
`extraction_types[0]`. This is documented as a known generator defect and
contained in the helpers. Fixing it in templates is Phase 3 below, for a
separate decision.

---

## Decision for the user

**Should the backend also accept a single comma-joined `extraction_types`
value?**

- **For:** 0.17.1 and older TypeScript and Python installs start working
  without an upgrade.
- **Against:** it widens the API beyond its own spec and permanently hides
  this class of client bug. Every other client is held to one part per value.

This plan does **not** include it unless the user asks.

---

## Phase 1: backend (`gemina-api-v2`)

Work in a worktree off `origin/staging`. The main working tree has unrelated
uncommitted changes; leave it alone.

1. **Test first.** Add three route-level tests that post camelCase JSON
   (`{"url": ..., "externalId": ..., "extractionTypes": [...]}`) through the
   real `get_external_id_from_any` dependency, one each for `/requests/web`,
   `/uploads/web` and `/requests/user/web`. They must fail on current code
   with the "external_id is required" 422.
2. **Fix** `get_external_id_from_any`'s JSON branch to read `externalId` and
   `external_id`.
   - If both are present and differ, raise the existing
     `UnprocessableError` with a description naming both keys. Never pick
     one silently.
   - Form and query lookups are unchanged.
3. **More tests.** Snake_case JSON still works. Both keys with the same value
   work. Both keys with different values give the 422. A missing id still
   gives the existing 422.
4. Run unit tests with `--asyncio-mode=auto` (without it, async tests skip
   silently). Run the documents and policy integration tests too.
5. Prod-ready self-review, then the Astra loop.
6. **Ask first, then push to `staging`** (staging deploys from it). Check
   the deployed pod has the change: multi-merge deploys race, so grep the
   pod.

## Phase 2: SDK fixes (`gemina-sdk`, branch `fix/multipart-lists-url-id`)

The repo's rule is that generator defects are contained in the hand-written
layer, so this phase changes no generated code. `python tools/generate.py --check`
must stay zero-diff; that proves it.

### 2a. TypeScript

- In `processDocument`'s Blob branch, build the multipart request in the
  helper, the way the C# `DocumentTransport` does:
  - one `extraction_types` part per value;
  - the same scalar fields the generated method sends, as plain text.
- Send it through the generated `BaseAPI` `request` path, so auth, base URL,
  middleware and the response parsing stay those of the generated client.
  Parse the response with the generated `DocumentProcessingResultOutDTOFromJSON`.
- Keep `asProcessingErrorIfFailedResult` on the submit error path.
- **Wire test:** capture the real multipart body (the existing capture at
  `test/helpers.test.ts:430`) and submit two types plus every option. Assert:
  - two bare `extraction_types` parts, in order;
  - `model_type` and `template_id` sent as plain text, not quoted;
  - booleans as `true`/`false`;
  - the file's filename and MIME type unchanged.
- **URL test:** assert the JSON body key is `externalId`.

### 2b. Python

- Give the file branch of `process_document` a helper-owned multipart submit:
  - repeated `extraction_types` parts;
  - sent through the generated client's configured HTTPX transport, so auth,
    UA and base URL are reused;
  - response deserialized through the generated `ApiClient` and the
    `DocumentProcessingResultOutDTO` model, with the same tolerant settings
    the poll path uses (unknown enum values included).
- **Error mapping:** a non-2xx response raises the same generated exception
  types the generated method raises, so callers' `except` clauses keep
  working. A terminal `failed` body still becomes `GeminaProcessingError`.
- **Filename:** check what a raw-bytes source gets.
  `_name_anonymous_bytes` sniffs an extension. Also check whether the
  public signature accepts `(filename, bytes)` (today it raises
  `TypeError`). If it doesn't, the tutorial example passes a path instead.
  Document the answer; don't widen the signature here.
- **Wire test:** the same assertions as TypeScript, captured at the HTTPX
  transport (`httpx.MockTransport`), not with a fake API.

### 2c. Java

- In `GeminaApiClient.buildRequestBodyMultipart`, convert scalar form values
  to their wire strings the way list items already are:
  - enums by their value;
  - `UUID` by `toString`;
  - booleans as `true`/`false`.
- **Wire test:** two types plus `modelType` and `templateId`. Assert unquoted
  values and bare repeated `extraction_types`.

### 2d. C# and PHP

- No code change.
- Add the two-type wire assertion to C#'s `MultipartWireTests.cs:157`, which
  today uses one type. PHP already has it.
- Add URL-key assertions to both if they're missing.

### 2e. Contract, docs, changelog

- **`docs/HELPER_CONTRACT.md` §4:** add required tests:
  - "a two-type file submit sends one bare `extraction_types` part per value";
  - "scalar options are plain text";
  - "a URL submit sends `externalId`".
- **`config/README.md`:** correct the multipart note. All five helpers build
  the file multipart themselves. The generated methods stay wrong in all
  five, and Phase 3 covers that.
- **`CHANGELOG.md` v0.17.2:**
  - TypeScript and Python multi-type file uploads fixed;
  - Java model type and template id fixed;
  - URL uploads need API ≥ the Phase 1 release (fixed on the server, no SDK
    change).
- Each README: show a two-type example where the quickstart shows one, if
  that's clearer.

### 2f. Smoke runs

Opt-in paid scenarios, like the existing ones:
- each language sends a two-type file;
- each language sends a URL (needs Phase 1 on staging);
- Java also sends a model type.

Run all five against staging through `tools/smoke.py`, in Docker for C#,
Java and PHP.

### 2g. Review

Unit tests in all five languages, `generate.py --check`, prod-ready, then
the Astra loop until clean.

## Phase 3 (separate decision): fix the generated methods

Template overrides, or a spec-normalization pass in `generate.py` that
declares form-array encoding `explode: true`. The approach must be verified
per generator on pinned v7.23.0.

Done when a direct call to the generated upload methods sends correct
multipart in all five languages. The helpers' own multipart code can then be
removed (C# `DocumentTransport`'s multipart half, Java's list conversion,
PHP's `MultipartStream`), which consolidates five workarounds into one
generation rule.

Higher risk, since it means five template sets to maintain across generator
upgrades. Not required for batch G.

## Release and follow-ups

Ask before each step.

1. Backend PR `staging` → `main` (production), after the Phase 1 staging
   check.
2. SDK: merge to `main`, tag `v0.17.2`. One tag publishes all six artifacts
   (npm ×2, PyPI, NuGet, Maven Central, Packagist), so check each registry's
   version afterwards. `@gemina/elements` republishes unchanged; check the
   console's exact-minor pin doesn't care.
3. **Console:**
   - `src/config/sdkQuickstart.ts` hardcodes the Java `<version>0.17.1</version>`;
   - `public/docs/README_sdk_*.md` are synced copies of the READMEs.
4. **Website:** check whether its docs name an SDK version or show a
   one-type example; verify, don't assume.
5. Then batch G (guided examples per language) builds on 0.17.2.

## Staging state left by the investigation

- **contract:** its FileTag guide completed through the TypeScript SDK run.
- **bill3:** a new bills guide, ready, with no call recorded.
- Two new probe keys, both named "Batch G probe key".
- The Java 422 runs processed nothing.
