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
- **C#, Java and PHP helpers are correct**, Java only with its default
  client: `new GeminaClient(ApiClient)` with a plain generated `ApiClient`
  is broken too (see 2c). Each builds the multipart body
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

**Decided 2026-11-28: no.** The backend keeps one part per value. 0.17.1
TypeScript and Python users upgrade to 0.17.2.

The user also approved implementing Phase 1 and Phase 2, stopping before any
push or release. Console batch F waits for this fix.

---

## Phase 1: backend (`gemina-api-v2`)

Work in a worktree off `origin/staging`. The main working tree has unrelated
uncommitted changes; leave it alone.

1. **Test first.** Add three route-level tests that post camelCase JSON
   (`{"url": ..., "externalId": ..., "extractionTypes": [...]}`) through the
   real policy dependency, one each for `/requests/web`, `/uploads/web` and
   `/requests/user/web`.
   - They must fail on current code with the "external_id is required" 422.
   - Use the right credentials per route. `/requests/user/web` authenticates
     with a user JWT plus the matching key **id** (`router.py:615`,
     `authorization/api.py:210`). The raw-key fixture used for the other two
     routes would fail auth before it reached the fix.
2. **Fix: on the three JSON URL routes, the policy id comes from the same
   validated body the handler uses.** The policies (uniqueness, idempotency)
   and the handler must always see the same id.
   - **Why today's reader can't be patched in place.** For a JSON request
     it returns the query `external_id` before the body (`utils.py:1477`).
     The handler processes the DTO's body id (`router.py:519`), so
     `?external_id=A` with body `B` checks uniqueness on A and processes B.
     A matching hash and type set can then hand back A's earlier correlation.
   - It also decides "is this JSON" with `"application/json" in content_type`.
     FastAPI 0.110.3 parses `application/*+json`, and a body with no
     `Content-Type`, as JSON too (`fastapi/routing.py:231`). A header check
     would leave those paths on the query id.
   - It returns any truthy value straight to the policies. The DTO
     (1-100 character string) is validated only later, so a number or an
     object could reach the duplicate lookup's string column.
   - **Required behaviour for the three JSON routes:**
     - the id the policies get is the DTO's validated `external_id`, parsed
       from the same body FastAPI accepts (both spellings, through the alias
       plus `populate_by_name`);
     - an invalid id gets FastAPI's 422 before any policy runs;
     - a query `external_id` that differs from the body id gets the existing
       `UnprocessableError`; a matching one is fine.
   - **Requirements for the mechanism** (each one has a test in step 3):
     - (R1) OpenAPI still declares a required, resolvable
       `WebDocumentUploadInDTO` `requestBody` on all three operations
       (`router.py:410, 494, 613`). `generate.py --check` can't catch this,
       because it reads the frozen snapshot.
     - (R2) There is exactly one typed body binding. The id the policies see
       is the DTO's validated `external_id`, so it follows the DTO's alias
       precedence (with both spellings, `externalId` wins) and its field
       constraints.
     - (R3) An invalid id gives one field error in the existing sanitized
       422 envelope (`create_app.py:1249`, `request_validation.py:7`). No
       policy runs, and no correlation row is left behind.
     - (R4) Empty input, non-object JSON, and `text/plain` bodies (JSON-looking
       or not) get a controlled 4xx before any policy runs. Never a 500, and
       never an id taken from a body the handler would reject.
     - (R5) Authentication still runs before the policies.
   - **What's known about FastAPI 0.110.3**, from Astra's in-memory probes
     in rounds 3-5 and the pinned source:
     - JSON is parsed before dependencies are solved, but only for a
       non-empty body with a JSON media type. An empty body or a non-JSON
       type reaches dependencies unparsed (`fastapi/routing.py:228-245`), so
       a bare `request.json()` reader returns a 500 there.
     - A reader that takes only `Request` and removes the body from the
       handler drops the `requestBody` from OpenAPI.
     - Moving the single typed body into a dependency keeps it published.
     - Declaring the DTO in both a dependency and the handler duplicates the
       validation error, and the sibling correlation dependency still runs.
       That dependency inserts a correlation row and deletes it later if
       uncommitted (`correlation/utils.py:87, 97`).
     - Even with the DTO declared only once, reaching it through **both**
       the handler and the policy dependency still gave two identical
       `body.externalId` errors. FastAPI collects sub-dependency errors
       before it checks its dependency cache (`dependencies/utils.py:590`).
   - **Structure: one dependency path.** On each of the three JSON routes, a
     single authenticated dependency:
     - takes the typed `WebDocumentUploadInDTO`;
     - checks the query id against the DTO's id;
     - runs the **same policies in the same order** with the DTO's id:
       `CreditPolicy` first, then `ExternalIdUniquenessPolicy`, which also
       produces the idempotent replay (`router.py:413, 497, 617`,
       `policies/dependencies.py:60`);
     - returns the DTO to the handler.

     In Astra's probe on 0.110.3 this gave one error and kept the required
     OpenAPI body. The handler takes the DTO from that dependency only. The
     route tests (R1-R5) confirm it in the real app.
   - **Form and multipart routes:** precedence unchanged (form field, then
     query). They keep `get_external_id_from_any`.
3. **More tests:**
   - snake_case JSON still works;
   - both spellings with the same value work;
   - both spellings with **different** values: the uniqueness policy and the
     handler both receive the DTO's choice (`externalId`). Assert the exact
     id each one gets. Today the reader takes `external_id` and the DTO
     takes `externalId` (`utils.py:1493`, `dtos.py:28`).
   - an invalid `externalId` next to a valid `external_id` follows the DTO's
     result too;
   - an `application/*+json` body and a body without `Content-Type` both use
     the body id;
   - a query id that differs from the body id gives the 422, and a matching
     one works;
   - a non-string or over-long id gets exactly one field error, in the
     existing sanitized 422 envelope with no reflected input. No policy runs
     and no correlation row is left behind (R3);
   - malformed JSON gets the same 422 as today;
   - **credit still applies:** valid credentials, valid camelCase JSON and a
     zero balance give the existing 429 (`policies/credit.py:180`). The URL
     is never fetched, and the uniqueness lookup is never called
     (`uniqueness.py:31, 47, 102`), which proves the order;
   - **credentials still differ by route (R5):** on `/requests/user/web`,
     valid camelCase JSON with a valid raw API key and no user JWT gets the
     existing 401 (`authorization/api.py:187`), and neither policy is called;
   - empty input, a JSON array, and both kinds of `text/plain` body get a
     controlled 4xx with no policy run (R4);
   - `create_app().openapi()` still declares a required, resolvable
     `WebDocumentUploadInDTO` `requestBody` on all three operations;
   - a missing id still gives a 422;
   - multipart behaviour is unchanged.
   - **Idempotent replay.** Seed or wait for a completed original first:
     duplicate detection needs the `document_id` the worker writes after
     dispatch (`uniqueness.py:37`, `service.py:173`), so an immediate
     second POST doesn't prove anything. Then replay the same id, file and
     types through the route and assert the original correlation comes back.
4. Run unit tests with `--asyncio-mode=auto` (without it, async tests skip
   silently). Run the documents and policy integration tests too.
5. Prod-ready self-review, then the Astra loop.
6. **Ask first, then push to `staging`** (staging deploys from it).
   - Grep the pod for the change: multi-merge deploys race.
   - That isn't enough on its own. A real camelCase URL submit, polled to a
     result, must succeed on staging. The published 0.17.1 TypeScript helper
     already sends that JSON, so this gate doesn't wait for Phase 2.

## Phase 2: SDK fixes (`gemina-sdk`, branch `fix/multipart-lists-url-id`)

The repo's rule is that generator defects are contained in the hand-written
layer, so this phase changes no generated code. `python tools/generate.py --check`
must stay zero-diff; that proves it.

### Test standard for every language

Every wire test captures the bytes that would go on the network, not a
DTO or a fake API. Assert each multipart part's name and value individually:
- two bare `extraction_types` parts, each holding one value, in order;
- `model_type` and `template_id` as plain text;
- booleans as `true` and `false`, including an explicit `false`;
- options left out are not sent at all;
- the file's filename and MIME type are unchanged;
- for URL uploads, the serialized JSON body carries `externalId`.

**Two kinds of test:**
- **Regression tests must fail on `main` before the fix.** These cover the
  broken encodings: TypeScript and Python multi-type, Java scalars, Java's
  injected client, and the backend camelCase route.
- **Guard tests should pass before and after.** These cover the SDK URL
  keys, the already-correct C# and PHP encodings, and existing error
  behaviour, so the fix can't break them.

Label each test as one or the other in its name or docstring.

### 2a. TypeScript

- Keep calling the generated `this.documents.createDocumentProcessingRequest`.
  `BaseAPI.request` is protected, and the API-key header is set in the
  operation's request options (`DocumentApi.ts:467`), so a separate request
  path would lose auth.
- Pass a public `initOverrides` function (`runtime.ts:154-171`) that takes
  the operation's `FormData` from `init.body` and replaces the single joined
  `extraction_types` field with one field per value. Everything else stays
  the generated path:
  - the normalized Blob/File;
  - an injected `DocumentApi`;
  - middleware;
  - `ResponseError`;
  - the response parser;
  - `asProcessingErrorIfFailedResult` on the submit error path.
- **Wire test**, at the existing fetch capture (`test/helpers.test.ts:430`):
  - the standard assertions above;
  - the `X-API-Key` header;
  - a header added by a configured middleware.

### 2b. Python

- Keep the generated, validated entry point's behaviour. Callers keep:
  - `@validate_call` checks (id lengths, strict booleans, template UUID
    coercion);
  - the existing file conversion for paths, named streams and anonymous
    bytes (`api_client.py:556`);
  - default headers, UA, auth and absolute URL from
    `ApiClient.param_serialize` (`api_client.py:184-220`);
  - the REST layer's timeout and the pooled `AsyncClient` with its
    proxy/TLS settings (`rest.py:123`, `rest.py:180`);
  - response handling: the generated response map (`202`, typed `422`
    through `HTTPValidationError`) and the generated exception types. The
    map has no `500`; the helper parses a failed-result body out of the
    raised exception and turns it into `GeminaProcessingError`
    (`helpers.py:605`). That stays as is.
  - the same tolerant model parsing the poll path uses.
- **Change only the multipart encoding.** The serializer joins the list
  (`csv`, `api_client.py:499-502`), and `rest.py:161` builds a dict that
  would keep only the last value even with `multi`.
  - **The HTTPX call:** `files=` holds the existing file tuple, and
    `data=` is a mapping whose `extraction_types` value is a list. HTTPX
    emits one part per list item (`httpx/_multipart.py:247`). Don't pass a
    list of pairs as `data=`: HTTPX then treats it as raw content and
    ignores `files=` (`httpx/_content.py:197`).
  - **Wire strings only:** every value in `data=` must already be a string.
    - Keep the generated conversion of enums and UUIDs (`api_client.py:357`)
      before the list is split.
    - HTTPX would otherwise send `UploadExtractionTypeEnum.OCR` and
      `ModelType.VELOX` (checked by Astra with HTTPX 0.28.1).
  - **Content type:** let HTTPX set `Content-Type` with its boundary. The
    generated header has none (`rest.py:144` drops it today for the same
    reason).
  - **Tests:** pass the public enum objects. Parse the capture using the
    boundary from the actual request header.
  - **Booleans:** the generated path sends `False` as the bytes `False`
    (`rest.py:159`, checked by Astra at a `MockTransport`). Send `true` and
    `false` explicitly.
  - **Reuse the existing pooled `AsyncClient`.** Never swap the shared
    client out during an async call (`helpers.py:221`), since concurrent
    calls share it.
  - Pick the smallest mechanism that keeps every point above. Record the
    choice in the code comment and in `config/README.md`.
- **Move the tests to the new boundary.** The polling and error tests inject
  a fake at the generated operation (`tests/test_helpers.py:98`). Keep
  their coverage, and add tests at `httpx.MockTransport`:
  - a `202` submit followed by polling;
  - **a field-error `422`** (FastAPI's `detail` list): raises
    `UnprocessableEntityException` carrying `HTTPValidationError`, as today;
  - **a business-rule `422`** (`status: "failed"`, object `meta`, as for an
    undersized file, `documents/utils.py:255`): raises
    `GeminaProcessingError` with the result, as today (`helpers.py:605`);
  - a `500` failed-result body, with exactly one submit;
  - the standard wire assertions, plus host, API key and SDK user agent;
  - **local validation still runs:** `thinking="false"` (a string, as the
    raw-HTTP tutorial builds it, `tutorialExamples.ts:19`) raises Pydantic's
    `ValidationError` with **zero** requests at the transport, as it does
    today. A bypassed `@validate_call` would turn it into a paid submit.
- **Filename:** check what a raw-bytes source gets.
  `_name_anonymous_bytes` sniffs an extension. Also check whether the public
  signature accepts `(filename, bytes)` (today it raises `TypeError`). If it
  doesn't, the tutorial example passes a path instead. Document the answer;
  don't widen the signature here.

### 2c. Java

- In `GeminaApiClient.buildRequestBodyMultipart`, convert scalar form values
  to their wire strings the way list items already are:
  - enums by their value;
  - `UUID` by `toString`;
  - booleans as `true`/`false`, as `text/plain` parts.
- **The injected-client constructor.** `new GeminaClient(ApiClient)` keeps
  the caller's client as is (`GeminaClient.java:97`). With a plain generated
  `ApiClient`, even `processDocument` uses the broken list and scalar
  writers. Make the helper's file submit correct whatever `ApiClient` was
  injected, and keep **all** of that client's request configuration:
  - base URL (`ApiClient.java:1392`);
  - API-key auth (`ApiClient.java:1358`);
  - default headers and cookies (`ApiClient.java:1456`);
  - its OkHttp client and interceptors.

  If that can't be done cleanly, document that multipart callers must inject
  a `GeminaApiClient`, and narrow the changelog claim to match. Decide
  during implementation and record it.
- **Wire tests:**
  - **default client:** the standard assertions, plus each scalar part's
    media type;
  - **injected plain `ApiClient`**, set up with a custom base URL, an API
    key, a default header, a cookie and an interceptor. Assert every one
    reaches the capture server along with the correct body.
    - Also set `client.documents().setCustomBaseUrl(...)` to a **second**
      capture server (`DocumentApi.java:448`). The submit and the polls must
      both reach that document-level server, and the client-level one must
      receive neither. That's how the current helper behaves
      (`GeminaClient.java:578, 664`). (Only if the
    documented fallback is chosen instead: assert the documented behaviour.)
  - **URL body:** serialized through Gson, not inspected as a DTO
    (`GeminaClientTest.java:252` checks the DTO today).
- **The effective client.** `client.documents().setApiClient(...)` publicly
  replaces the client for that API group (`DocumentApi.java:77`). Today the
  submit and the polls both use the replacement. So the file submit chooses
  its transport from `documents().getApiClient()` at call time, never from
  the constructor argument. If the fallback is chosen instead, it applies to
  that effective client.
  - Test: replace the document client with one carrying a different key,
    and check that both the submit and the polls use it.
- The default facade hands its `GeminaApiClient` to the generated
  `DocumentApi` (`GeminaClient.java:157`). So the scalar fix also corrects
  direct `client.documents()` calls on all four file routes; a plain
  generated `ApiClient` stays broken.

**Decided during implementation: fix the injected client, no fallback.**
- `GeminaClient.documents()` now builds a package-private
  `GeminaDocumentApi extends DocumentApi` (the `GeminaFileTagApi` pattern;
  the declared return type stays `DocumentApi`). It overrides the public
  `createDocumentProcessingRequestCall`, which the generated sync,
  `WithHttpInfo` and async methods all build their call through.
- The override calls the generated builder on `getApiClient()`, the group's
  client at call time.
  - **A `GeminaApiClient` (or subclass):** its writer is already correct,
    so the call is returned exactly as the client finalized it, including
    whatever its `buildCall` applied (a per-call timeout, say). Its writer
    sends files through the inherited `addPartToMultiPartBuilder(..., File)`
    hook, as it did before this fix, so a subclass that customizes the file
    part still does, on FileTag uploads too.
  - **Any other client:** the body is rewritten, keeping the client's
    request (base URL or `setCustomBaseUrl`, API key, default headers and
    cookies, every tag) via `newBuilder()`. The file part is taken byte for
    byte from a form of the file alone, written by the client's own
    `buildRequestBodyMultipart` and file hook, so no header parsing is
    involved; the text parts use that client's `parameterToString`. The call
    runs on the client's OkHttp client, so its interceptors and client-level
    timeouts apply.
  - **Not corrected, by design:** a client whose `buildRequestBodyMultipart`
    returns something other than a `MultipartBody` (its own writer, or a
    decorated body such as a progress wrapper) owns the form encoding, so
    its call is sent as built, as before this fix. Its parts can't be read
    to correct them. A client whose file hook writes no part fails with
    `GeminaException` before sending, instead of uploading a form with no
    document.
  - **The limit:** for a plain client this has to be a new call. An OkHttp
    request's body can only be replaced by building a new request, and a
    plain client writes the body inside `buildRequest`, with no earlier
    public hook. So what a `buildCall` override does to the call it returns
    is not kept. The fix is to extend `GeminaApiClient`, documented on the
    override.
- Why: no copy of the client's config is needed. Default headers and
  cookies have no public getters, so a copy could never be complete. The
  existing mocked `GeminaClientTest`s keep working unchanged.
- The generated builder passes its own body to the auth step. This route's
  only auth is the `X-API-Key` header, which never reads it.
- Scope: `processDocument` and direct
  `client.documents().createDocumentProcessingRequest*` calls are correct
  with any `ApiClient`. The other three document file routes
  (`/requests/user`, `/uploads`, `/uploads/user`) are correct only through
  a `GeminaApiClient`. FileTag and template uploads send only the file, so
  this bug never reached them; they need `GeminaApiClient` only for the
  HEIC/HEIF/AVIF Content-Type. The 2e `config/README.md` and changelog
  wording should say exactly that.

### 2d. C# and PHP

- No production code change.
- **C#:** the capture at `MultipartWireTests.cs:133` keeps only the filename
  and MIME type. Capture the whole body, then apply the standard assertions
  with two types.
- **PHP:** the test at `GeminaClientTest.php:119` counts two bare names and
  searches for both values anywhere in the body. It would still pass if
  both parts held the joined list. Assert each part's value.
- Add serialized URL-key assertions to both if they're missing.

### 2e. Contract, docs, changelog

- **`docs/HELPER_CONTRACT.md` §4:** add required tests:
  - "a two-type file submit sends one bare `extraction_types` part per value";
  - "scalar options are plain text";
  - "a URL submit sends `externalId`".
- **`config/README.md`:** correct the multipart note, per language.
  - C# and PHP: the helpers build the file multipart themselves.
  - Python: the helper sends its own multipart through the generated client
    (2b).
  - TypeScript: the helper rewrites the generated `FormData` through
    `initOverrides` (2a).
  - Java: the `GeminaApiClient` writer fixes the helper and direct
    `client.documents()` calls; a plain generated `ApiClient` is still
    broken.

  Direct generated calls stay wrong in TypeScript, Python, C# and PHP, and
  Phase 3 covers that.
- **`CHANGELOG.md` v0.17.2:**
  - TypeScript and Python multi-type file uploads fixed;
  - Java model type and template id fixed (and the injected-client outcome
    from 2c);
  - URL uploads in every language: fixed on the server, no SDK change.
    The API's reported version doesn't change (`env.py` stays `1.12.0`),
    so name the fixing backend commit and its production deploy date.
- **The version bump, in the same release commit.** The release workflow
  checks every one of these against the tag (`release.yml:57-71`), or the tag
  fails before publishing:
  - `sdks/typescript/package.json` and `sdks/typescript/src/version.ts`;
  - `packages/elements/package.json` and `packages/elements/src/version.ts`;
  - `sdks/python/pyproject.toml` and `sdks/python/src/gemina/_version.py`;
  - `sdks/csharp/src/Gemina.Sdk/Gemina.Sdk.csproj` and
    `Helpers/SdkVersion.cs`;
  - `sdks/java/pom.xml`, `SdkVersion.java` and the Java README's
    `<version>`;
  - `sdks/php/src/SdkVersion.php`.

  PHP has no manifest version: Packagist takes it from the mirror tag
  (`release.yml:224`). Also bump both npm lockfile root versions for
  consistency, even though the workflow doesn't check them. Run the
  workflow's check commands locally against that commit before tagging.
- Each README: show a two-type example where the quickstart shows one, if
  that's clearer.
  - Then pick the result by its `meta.extractionType` (`invoice_headers`)
    before reading `vendorName` or `totalAmount`. Never use
    `extractions[0]`: the backend orders results by creation time, then
    id, not by request order (`documents/utils.py:836, 849`).
  - Also guard the selected row's `values`. A two-type invoice can return
    successful line items and an empty header row with `values = null`, as
    a `partial` result (`documents/utils.py:897`). The Python and C#
    examples would then index null, and Java would call `values.get(...)`
    on null. Run each example against that mixed result.
  - **Guard each displayed field too.** A header row can be populated with a
    null field, for example a total with no recognised currency
    (`invoice_headers_result.py:33, 40`), and then `values["currency"]["value"]`
    raises. Type checkers can't catch it, because the entries are typed
    `Any`. Test with a populated header row that has a null displayed field.
    The console snippets' `totalAmount` gets the same check.
  - **URL examples use the real sample.** The TypeScript, Python, C# and
    Java READMEs submit `https://example.com/invoice.pdf` and PHP submits
    `https://example.com/invoices/2026-06.pdf`
    (`typescript/README.md:53`, `python/README.md:66`,
    `csharp/README.md:63`, `java/README.md:78`, `php/README.md:57`). Both
    fail to download once URL uploads work. Replace them with the backend's
    versioned public invoice URL from 2f, the same one the smoke and the
    console panel use, and check that `grep -rn example.com sdks/*/README.md`
    prints nothing.
  - **The Python URL block must run when pasted.** It defines
    `async def from_url()` but never calls it (`python/README.md:60`), so a
    copied block sends nothing. Add `import asyncio` and
    `asyncio.run(from_url())`, then run the block against a recording client
    and assert it sends one POST to `/api/v1/documents/requests/web` with the
    sample URL.
  - **Fixture order:** in the populated-header fixture, put
    `invoice_line_items` first and `invoice_headers` second (an order the
    backend allows). Give the header a known total and assert each example
    displays it, so picking the wrong row can't pass by printing nothing.

### 2f. Smoke runs

- **Fix the key leak first.** `tools/smoke.py:43` builds
  `docker run -e GEMINA_API_KEY=<value>` and prints the whole command (and a
  failed run prints it again). Forward variables by name (`-e GEMINA_API_KEY`)
  so values never reach the log.
- **Fixture:** the checked-in `one-page.pdf` files are 669 bytes, and the
  backend rejects anything under 1,024 bytes with a 422
  (`documents/utils.py:247, 255`). The file smokes use a real invoice within
  the backend's limits instead: the backend's versioned invoice sample,
  checked against its recorded digest (`onboarding/catalog.py:59`). The URL
  smoke uses that sample's public URL.
  - That sample is a PNG (`sample-invoice-1.png`), and the TypeScript smoke
    builds its `Blob` as `application/pdf` (`typescript/smoke/smoke.mjs:41`).
    The backend trusts a supported declared type (`media/resolve.py:70`), so
    a swapped file alone would pass while recording the wrong type. Change
    each smoke's declared type with the file, and assert the result's
    `meta.contentType` is `image/png`.
- **New opt-in scenarios**, paid, like the existing add-on one:
  - each language sends a two-type file;
  - each language sends a URL (needs Phase 1 on staging);
  - Java also sends a model type.
- Forward the new flag(s) and any fixture URL through `FORWARDED_ENV`
  (`smoke.py:30`). All five languages run in Docker (`config/smoke.json`).
- Each requested scenario prints that it ran. A green run that skipped a
  scenario must not count.
- **Assert both named extraction types on the initial upload's result.** A
  terminal status alone would also pass if only the last type survived.
- Run all five against staging.

### 2g. Review

- Unit tests in all five languages.
- `git diff --exit-code main -- <every generated destination in
  config/languages.json>` passes, which proves no generated code changed.
  Take the paths from that file: C#'s directory is `Generated`, capitalised,
  and a lowercase glob would miss it.
- `generate.py --check` on a clean checkout of the implementation commit,
  as CI runs it. It reports every modified file under `sdks/`, so it can't
  run on a dirty tree.
- Prod-ready, then the Astra loop until clean.

### Implementation review log (Astra, gpt-6.2-astra high)

**Round 1, 10 findings: 9 accepted, 1 rejected.**
- Accepted:
  - Python: the file submit used the constructor's client, so a replaced
    `documents.api_client` split the submit and the polls across two
    accounts;
  - Java: per-call settings applied in the injected client's `buildCall`,
    and its file-part hook;
  - TypeScript: a `FormData` from another realm was rejected;
  - smoke: a requested scenario that no selected language supports passed
    green;
  - C#: lossless byte capture of the file part, a unique temp directory, and
    `using System.Linq` in the README;
  - Python and TypeScript: URL wire tests for both a supplied and a
    generated id.
- Rejected: a fixture-URL variable for the smoke runs. Staging can fetch the
  canonical public sample, so the variable would be flexibility nobody needs.

**Round 2, 7 findings, all accepted:**
- Python: building a fresh `DocumentApi` skipped a caller's override of
  `create_document_processing_request`;
- Java: an unquoted `name=file` dropped the file silently; a sync submit
  cleared the request tag; a decorated multipart body was refused;
- the README `Collections` import;
- smoke flags: `0` or `false` enabled a paid scenario;
- a TypeScript test was labelled guard but fails before the fix.

**Round 3, 4 findings: 2 accepted, 2 rejected.**
- Accepted: the config guide and `GeminaApiClient` Javadoc no longer say
  "any injected `ApiClient`"; two Python tests that pass on the baseline are
  labelled guards.
- Rejected: a Python spy built as `AsyncMock(wraps=<bound original>)` still
  sends the joined list.
  - Before this change it sent the joined list too, so it isn't a
    regression.
  - Reaching it means changing serialization on the shared `ApiClient` for
    every caller, which 2b rules out.
- Rejected: a hand-written Java multipart writer on a plain generated
  `ApiClient` whose file part depends on another form field.
  - The default client and `GeminaApiClient` don't go through this path.
  - It needs a custom writer on a client the docs already tell callers to
    replace with `GeminaApiClient`.
  - Each further workaround for that path has opened a new edge (rounds 1-3).

**Round 4, 5 findings: 3 accepted, 2 rejected.**
- Accepted:
  - TypeScript splits the types the operation actually appended, so an
    injected `DocumentApi` that changes them keeps control (reversed in round
    5);
  - the smoke harness names an invalid flag without echoing its value;
  - a Java test that passes on the baseline is labelled a guard.
- Rejected:
  - a Python `DocumentApi` subclass that stores state on `self` during the
    submit, which round 2's per-call copy doesn't carry back;
  - a Java plain `ApiClient` whose `buildRequest` injects its own form
    fields.

  Both are custom subclasses of generated classes that change the operation
  itself. Neither is a documented extension point. Carrying either through
  needs the shared-serializer change 2b rules out, or more decoding of the
  plain-client path the docs already steer callers away from.

**Round 5, 4 findings, all accepted:**
- TypeScript: splitting the appended string turned one malformed value
  (`"ocr,invoice_headers"` from JavaScript) into two paid extractions.
  - The override uses the caller's list again, which reverses round 4's
    TypeScript change.
  - A `DocumentApi` subclass that rewrites the types is rejected, like the
    matching Python and Java cases in round 4.
- Java: a null list item was dropped silently on the plain-client path.
- Python: the 503 tests check that the original exception is re-raised, and
  the README says which streams keep their filename.

**Round 6, 3 findings: 2 accepted, 1 rejected.**
- Accepted: the TypeScript README prints "unavailable", not 0, when the
  line items are missing; the malformed-value test passes on the baseline
  and is labelled a guard.
- Rejected: a plain generated Java `ApiClient` with a file hook that has side
  effects runs that hook twice per submit. It's the same plain-client,
  custom-writer path rejected in rounds 3 and 4. The default client and
  `GeminaApiClient` return the call as built and run the hook once.

**Round 7, 2 findings: 1 accepted, 1 rejected.**
- Accepted: the TypeScript realm-test fake now treats `initOverrides` as
  optional, as the generated operation does. The single-type case passes on
  the baseline and is labelled a guard.
- Rejected: a plain Java `ApiClient` whose writer wraps the body only when
  `extraction_types` is present. Same plain-client, custom-writer path as
  rounds 3, 4 and 6.

**Round 8, 3 findings, all accepted:**
- the Python boolean wire test compares every value under each name;
- the TypeScript README points to `result.status` for the document outcome;
- three Java FileTag wire tests are labelled `guard_`.

**Round 9, 2 findings: 1 accepted, 1 rejected.**
- Accepted: the TypeScript two-type smoke passes a copy of the types, so its
  check always covers both requested types.
- Rejected: the PHP smoke's paid file scenarios can't find the shared PNG in
  a standalone checkout of the Packagist mirror.
  - The mirror is a read-only subtree split for Packagist; the smoke runs
    from this repo through `tools/smoke.py`.
  - The default smoke needs no fixture and still runs there.
  - A second copy of the 392 KB fixture inside `sdks/php` would be
    duplication for a path nobody uses.

**Round 10: no findings.** The SDK review loop is closed.

### Backend implementation review log (Astra, gpt-6.2-astra high)

Independent review first: no must-fix in `src/`. Five test and readability
findings were fixed (`c468682d`): the shared `started_dependencies` fixture,
one helper module for the two new test files, one policy-list helper, an
accurate form-reader error, and exact 401 descriptions.

**Round 1, 2 findings: 1 accepted, 1 rejected.**
- Accepted: a repeated `?external_id=` was compared by its last value only,
  so `?external_id=A&external_id=B` with body `B` passed. Every value is now
  compared.
- Rejected: after a body validation error, the sibling `create_correlation_id`
  still inserts and then deletes a row, so a failing insert would turn the 422
  into a 500.
  - That's how every upload route works today, multipart included.
  - R3's "no correlation row left behind" holds.
  - Making correlation creation wait for the body and the policies is a wider
    change than this fix.

**Round 2, 1 finding, accepted:** the `/uploads/web` route tests left
cancelled futures in the process-wide `listener.WAITERS`. Each test now gets
its own registry, and the tests assert what each route registers.

## Phase 3 (separate decision): fix the generated methods

Template overrides, or a spec-normalization pass in `generate.py` that
declares form-array encoding `explode: true`. The approach must be verified
per generator on pinned v7.23.0.

Done when a direct call to any of the four generated file operations sends
correct multipart in all five languages: `/requests`, `/requests/user`,
`/uploads` and `/uploads/user` (TypeScript alone has four separate join
sites, `DocumentApi.ts:504, 630, 2103, 2229`).

A helper's own multipart code can be removed only when the generated path
also matches everything else the helper does:
- filename and MIME type for named and anonymous streams. C#'s generated
  writer names a non-`FileStream` `no_file_name_provided` and sends
  `application/octet-stream` (`Generated/Client/ApiClient.cs:378`); that is
  the baseline. Assert the resolved per-format MIME type;
- failed-result mapping;
- tolerant response parsing (`DocumentTransport.cs:152, 330`).

When that holds, removing C# `DocumentTransport`'s multipart half, Java's
list conversion and PHP's `MultipartStream` consolidates five workarounds
into one generation rule.

- Run the Phase 3 acceptance tests with a plain generated Java
  `ApiClient`, since `GeminaApiClient` would otherwise mask the defect.
- **C#:** `RequestOptions.FormParameters` is a `Dictionary<string, string>`
  (`RequestOptions.cs:44`). A template that adds one entry per type would
  throw on the second key. So this needs a repeat-capable collection and a
  RestSharp writer that uses it (`ApiClient.cs:326`), while keeping the
  public dictionary for existing callers.
- Run both C# sync and async operations; they use different list
  serializers (`DocumentApi.cs:2379, 2518`).
- **C# single submit:** the generated async POST applies the public
  `RetryConfiguration.AsyncRetryPolicy` (`ApiClient.cs:617`). The helper's
  file submit sends exactly once today (`DocumentTransport.cs:306`), and the
  backend only detects a duplicate after the worker records a
  `document_id`. So moving the file helper onto the generated path must
  keep one POST per submit. Test it with a retry policy installed and a
  transient failure.
- **PHP multibyte ids:** the generated operation checks `external_id` and
  `end_user_id` length with `strlen()`, which counts bytes
  (`DocumentApi.php:1225, 1247`). A 60-character Hebrew id is over 100
  bytes, but the helper sends it today and the backend accepts up to 100
  characters. Fix that check, and add a multibyte parity test for both
  fields, before retiring the PHP helper.

- **More parity points** that the helpers handle today and the generated
  paths don't:
  - **C# connection errors:** a refused connection reaches the caller as
    RestSharp's original exception (`DocumentTransport.cs:308`). The
    generated path copies the message into an `ApiResponse`, ignores
    status 0, and can return null `Data` (`ApiClient.cs:406`,
    `Configuration.cs:53`).
  - **PHP with Guzzle `http_errors => false`:** a field-error 422 reaches
    the caller as `ApiException` with its body and headers
    (`GeminaClient.php:522`). The generated operation returns an
    `HTTPValidationError` instead (`DocumentApi.php:1054`), and the facade
    then throws a generic `GeminaException`.
  - **PHP empty `endUserId`:** the helper sends it, and FastAPI binds it to
    `None`. The generated check throws `InvalidArgumentException` before
    sending (`DocumentApi.php:1250`).

Phase 3 gets **its own plan and review loop** before any work. That plan
starts from the conditions listed here and adds a parity suite covering
everything each helper does today. Not required for batch G.

Higher risk, since it means five template sets to maintain across generator
upgrades.

## Release and follow-ups

Ask before each step.

1. **Backend PR `staging` → `main` (production)**, after the Phase 1 staging
   check. The merge isn't the finish line. The workflow ends in rollout
   restarts (`build-and-push.yml:605-615`), so confirm:
   - the rollout completed;
   - the production pod serves the fixing commit;
   - a live camelCase URL request succeeds.
2. **SDK**, only after step 1 is confirmed, because the changelog promises
   URL uploads work:
   - merge to `main` and tag `v0.17.2`;
   - one tag publishes all six artifacts (npm ×2, PyPI, NuGet, Maven Central,
     Packagist), so check each registry's version afterwards;
   - `@gemina/elements` republishes unchanged. The console pins it exactly
     at 0.16.1, so nothing moves.
3. **Console:**
   - `src/config/sdkQuickstart.ts` hardcodes the Java
     `<version>0.17.1</version>`;
   - the C#, Java and Python snippets there pass `ExtractionTypeModel`, but
     the helpers take `UploadExtractionTypeEnum` (`GeminaClient.cs:342`,
     `GeminaClient.java:385`, `helpers.py:329`).
     - C# and Java don't compile.
     - Python runs, but a type checker rejects it.

     Fix all three, then compile or type-check them against the published
     packages.
     - The Python snippet also needs `async def main() -> None`. Without the
       annotation, mypy skips the body and would pass even with the old
       enum.
     - It must pick the extraction by type and handle missing data: the
       helper returns `empty` and `partial` results, and `data`,
       `extractions` and `values` are all optional.
     - Run the checker on that exact snippet.
   - The PHP snippet has the same missing-data problem. It calls
     `getExtractions()[0]->getValues()` before its `?? 'n/a'` fallback, so a
     valid `empty` result ends it with a PHP error. Pick `invoice_headers` by
     type, handle no match, and run the snippet against an empty result.
   - The TypeScript snippet, the first one the panel shows
     (`SdkQuickstartPanel.tsx:18`), submits `https://example.com/invoice.pdf`,
     which returns 404 (`sdkQuickstart.ts:40`). Once URL uploads work, a
     copied snippet would fail on the download. Use the versioned public
     invoice sample from 2f, and run the exact copied snippet once. The
     snippets target production (the SDK's default origin), so run that
     check after the console release, with a production key. A key made in
     the staging console sends a copied snippet to production unless you add
     the staging base URL yourself.
     After the sync below, check that the five synced
     `public/docs/README_sdk_*.md` guides contain that URL and no
     `example.com` link.
   - `public/docs/README_sdk_*.md` are synced copies of the READMEs, and the
     sync is manual. Run `tools/sync_console_docs.sh` from the tagged SDK
     checkout, and include the refreshed copies in the console change.
     Otherwise the downloadable Java guide stays on 0.17.1 and the Python
     one keeps `extractions[0]`.
   - Leave the console's own `@gemina/sdk` dependency (`^0.8.0`, resolved by
     `@gemina/elements` 0.16.1, which calls it at runtime for the
     verification panel). That panel only reads extractions and submits
     validations, never a multipart upload or a URL submit, so 0.17.2
     changes nothing for it.
4. **Website:** check whether its docs name an SDK version or show a
   one-type example; verify, don't assume.
5. **Then batch G** (guided examples per language) builds on 0.17.2.
   - Each example sends the setup's own canonical `externalId`, the attempt
     UUID exactly as the API returns it.
   - Tutorial binding parses the id as a UUID and writes back `str(row.id)`
     (`bindings.py:58, 113`). The uniqueness check compares the original
     string exactly (`uniqueness.py:36`). So a re-spelled UUID could miss the
     earlier correlation on a rerun, and an SDK-generated id wouldn't bind
     to the attempt at all.
   - Each language's first real run uses a fresh attempt of its own. A
     replay compares only the file hash and the type set, so reusing one
     completed attempt across languages would hand back the first
     language's result even if a later example dropped its settings.
   - **An interrupted first run must not upload again.** The current
     raw-HTTP example saves the correlation id right after the 202, before
     the first poll (`tutorialExamples.ts:106`). The SDK helpers keep that
     id to themselves while they poll (`helpers.py:428`,
     `helpers.ts:548`). So an SDK example stopped mid-poll and rerun would
     upload the file again.
     - Batch G's plan must say how each example saves the accepted id
       before it polls.
     - Calling the generated submit method directly doesn't work for the
       two-type bills guide in TypeScript or Python on 0.17.2: their
       generated methods still join the types, so the request gets a 422
       before there's an id to save (`document_api.py:997`,
       `DocumentApi.ts:504`).
     - Options for those languages, for batch G's plan to choose from:
       - **No new release needed:** call `processDocument` with a zero
         polling timeout. It submits once with the corrected encoding and
         raises `GeminaTimeoutError` carrying the correlation id before the
         first poll (`helpers.ts:630`, `helpers.py:556`, checked by Astra).
         The example saves the id, then polls through the public result
         operation. It's the contract's documented resume path
         (HELPER_CONTRACT §2), but it reads oddly in a teaching example.
       - **An SDK addition** in a later release: a submit-only entry point,
         or an `onSubmitted` callback, using the helper's encoding.
       - **Phase 3**, which fixes the generated methods.
     - Test: stop after the 202, rerun the same snippet, and check for a
       GET on the original correlation with no second POST.
   - **First, each fresh attempt reaches `tutorialComplete`** after the
     promised workflow. Matching metadata isn't enough: the backend needs
     every expected extraction successful or empty, at least one with real
     data, and the search or answer delivered for those guides
     (`onboarding/outcomes.py:13`, `attempt_dal.py:801`,
     `bindings.py:288, 315`).
   - Then replay that language's own attempt with the same id. The replay
     must really send a **second POST** with the original key, id, bytes and
     types, so it exercises duplicate detection.
     - The ordinary example skips the submit when it has a saved
       correlation, and reads an existing FileTag result with a GET
       (`tutorialExamples.ts:65`).
     - A copy taken after completion embeds the server's correlation and
       FileTag document ids, and those win over the local state file
       (`tutorialExamples.ts:31`). Its 409 handling can also look like
       progress (`tutorialExamples.ts:55`).
     - So the replay runs the original pre-submit snippet with local state
       cleared, or calls the submit explicitly. It asserts the second
       POST's own response before any follow-up GET: HTTP 202 with the
       original correlation for document processing, or HTTP 200 with both
       original ids for FileTag.
     - Keep the resume behaviour for users.
     - Document processing: assert the original correlation comes back.
     - FileTag: a replay returns the saved result, which has no correlation
       field (`filetag/service.py:241`, `filetag/dtos.py:89`). Assert the
       same `documentId` and `documentExtractionId`.
   - **A fresh attempt can succeed with dropped settings.** The service fills
     missing options from the account's defaults (`service.py:147`), and
     the first submit records whatever it resolved (`attempt_dal.py:406`).
     So for document-processing guides, assert the explicit fields on the
     outgoing request, and check the first result's extraction metadata
     against the guide preset. FileTag guides have no preset
     (`extractionSettings` is null, `journeys.py:69`): assert the outgoing
     query `external_id`, and the returned `documentId` and
     `documentExtractionId`.
   - **Don't reuse the raw-HTTP example's setup values as they are**
     (`tutorialExamples.ts:11`):
     - its base URL includes `/api/v1`, which the SDKs add themselves;
     - it sends booleans as strings, and Python's strict validation rejects
       those.

     Build SDK examples from the API origin and the attempt's real
     booleans.

## Implementation status (2026-11-29)

- **Phase 1 (backend):** `gemina-api-v2` branch `fix/url-external-id`
  (`22152594`, `c468682d`, `14f605bf`, `4d52308a`). Reviewed by an
  independent reviewer and by Astra (3 rounds, clean). Pushed to `staging`
  (fast-forward from `0bdfdb3e`); CI, migration and rollout passed; the pod
  serves the new `get_web_document_upload`. PR #362 (`staging` → `main`) is
  open and not merged.
- **Staging gate passed:** the published 0.17.1 TypeScript SDK's URL upload
  (camelCase `externalId`, generated by the SDK) returned `success`,
  `contentType: image/png`, with the right supplier and total.
- **Phase 2 (SDK):** branch `fix/multipart-lists-url-id`, not pushed.
  Reviewed by an independent reviewer and by Astra (10 rounds, clean). Every
  CI job passes on a clean checkout: regeneration zero-diff, TypeScript 170,
  Elements 593, Python 161, Java 141, C# 178, PHP 116 + 1 locale skip, tools
  15.
- **Live smokes on staging (account bill3, 35.5 credits):** all green.
  - TypeScript and Python: add-on, two-types, url-upload.
  - Java: two-types, url-upload, model-type.
  - PHP: two-types, url-upload.
  - C#: two-types, url-upload, run as root because of the host's .NET
    mutex quirk.
  - The key appears 0 times in either log.
- **Backend in production (2026-11-29):** PR #362 merged as `a83f756d`
  (fix commits `22152594`..`4d52308a`).
  - The workflow passed: unit tests, image, migration and rollout.
  - All 3 production pods run `sha256:487fb01c…`, the image it pushed.
  - A live camelCase URL upload with the published 0.17.1 TypeScript SDK on
    `api.gemina.co` returned `success`, `image/png`, with the right supplier
    and total.
- **SDK v0.17.2 released (2026-11-29):** release commit `a8cdf69`, merged to
  `main` as `531a113`. The changelog's "Unreleased" TypeScript
  `SharedArrayBuffer` typing note from `main` moved into v0.17.2.
  - Every CI job passed on the merge commit before the push.
  - Tag `v0.17.2`: all 8 release jobs passed.
  - npm (`@gemina/sdk`, `@gemina/elements`, both `latest`), PyPI, NuGet,
    Maven Central and Packagist all serve 0.17.2.
  - The published `@gemina/sdk` 0.17.2 sent a two-type file to production:
    `success`, both types, 6 line items.
- **Console (2026-11-29):** gemina-console `27118ca`, pushed with batch F
  and deployed by Cloudflare Pages.
  - The snippets were fixed and checked against the published 0.17.2
    packages: `tsc --strict`, `mypy --strict`, `dotnet build`, `javac` and
    `php`. The old C# and Java snippets fail to compile, as a negative
    control.
  - Python and PHP were run against empty, partial and null-field results.
  - The exact TypeScript snippet ran against production.
  - The guides were synced from `v0.17.2`.
  - A probe of 6 SDKs × 8 widths × Chromium, Firefox and WebKit passed all
    147 checks.
  - Astra: no findings.
  - The live bundle and the Java guide serve the new text.
- **Website (2026-11-29):** gemina-website-en `aff00df`, live on www.gemina.co.
  - The SDK quickstarts pick results by type and handle missing data. They
    request `invoice_headers` only, so the page's add-extractions example
    (`invoice_line_items`) doesn't hit a 409.
  - Python installs `gemina>=0.17.2`, and Java is 0.17.2.
  - The PHP raw upload was broken: `extraction_types[0]` returned a 422 on
    staging. It now uses Guzzle multipart, lets HTTP errors throw, and opens
    the file with `tryFopen`.
  - Astra took 3 rounds to clean. A probe of 144 checks across 3 engines and
    8 widths passed.
  - The console got the same Python install pin (`08ec5e6`).
  - Evidence page: https://claude.ai/artifact/VSmaH5errjwCNNQZWKsGw2
- **Was left for release:** the SDK release commit (version bump to 0.17.2, CHANGELOG date, backend
  commit and deploy date), merge to `main`, tag `v0.17.2`; then the console
  step.

## Staging state left by the investigation

- **contract:** its FileTag guide completed through the TypeScript SDK run.
- **bill3:** a new bills guide, ready, with no call recorded.
- Two new probe keys, both named "Batch G probe key".
- The Java 422 runs processed nothing.
- bill3: 13 smoke documents and 1 gate document from the implementation
  runs (2026-11-29).

## Plan review log (Astra, gpt-6.2-astra high)

**Round 1, 14 findings. 13 accepted and folded in above:**
- the policy and the handler using different ids (query before body);
- TypeScript auth on a separate request path;
- the Python transport losing auth, UA, timeout and validation;
- the missing version bump;
- the smoke harness printing the key;
- Java's injected client;
- weak per-language tests;
- smoke runs that could skip a scenario or miss a truncated list;
- tutorial id canonicalisation for batch G;
- Phase 3 removal criteria;
- production rollout gating;
- the console's C#/Java snippets not compiling;
- `generate.py --check` needing a clean tree.

**Rejected, in part:** upgrading the console's own `@gemina/sdk` dependency.
(Round 2 corrected the reason; see below.)

**Round 2, 11 findings, all accepted:**
- the JSON policy id comes from the validated DTO body, with the
  `+json` and no-`Content-Type` cases and pre-policy validation;
- the replay test is seeded with a completed original, and batch G uses
  fresh attempts per language;
- the exact HTTPX call and boolean encoding for Python;
- the injected Java client keeps its base URL, auth, headers and cookies;
- regression tests are separated from guard tests;
- the staging gate needs a real camelCase URL run, and `/requests/user/web`
  needs JWT auth;
- the per-language `config/README` note, Phase 3 test clients, and C#
  sync and async;
- the generated-path diff includes C#'s `Generated`;
- the exact version-file list (`SdkVersion.java`, PHP from the tag);
- the console keeps its SDK pin, but for the corrected reason: Elements
  calls the SDK at runtime, though only for reads and validations.

**Round 3, 8 findings, 7 accepted:**
- a test for both spellings with different values, following the DTO's
  precedence;
- Python wire strings and HTTPX's own content type;
- one body binding (declaring the DTO twice duplicates errors and runs the
  correlation dependency);
- batch G: checking the first run's settings, and the raw example's base URL
  and booleans;
- FileTag replay assertions;
- README result selection by extraction type;
- the console Python snippet.

**Round 4, 8 findings, all accepted:**
- the handler keeps its typed body, so the OpenAPI `requestBody` stays;
- an invalid id becomes FastAPI's `RequestValidationError`, not a 500;
- a smoke fixture of at least 1,024 bytes;
- a replay that really sends a second POST;
- the Python snippet's annotation and missing-data handling;
- C#'s repeat-capable form collection for Phase 3;
- the FileTag exception to the preset check;
- C#'s `application/octet-stream` baseline.

**Round 5, 9 findings: 7 accepted, 1 accepted only for Phase 3, 1
rejected.**
- **Accepted:**
  - Phase 1 restated as requirements R1-R5 plus the known FastAPI facts,
    including empty, non-object and `text/plain` bodies. Round 5's probe
    showed that moving the single typed body into a dependency keeps the
    OpenAPI body, which corrects round 4's broader reading.
  - The Python business-rule 422 guard.
  - Java's document-level base URL override.
  - PHP's multibyte id check before Phase 3.
  - Replay verification through the real second POST.
  - `tutorialComplete` before the replay.
  - The PHP quickstart snippet.
- **Accepted only for Phase 3:** C# submit retries. Today's file helper
  sends once, so this is a condition on moving it to the generated path.
  The URL path's opt-in retry is pre-existing, is on a path this plan
  doesn't change, and needs the caller to install a retry policy.
- **Rejected:** rejecting NUL characters in URL ids. It's pre-existing on
  every upload route, multipart included, and not introduced here. It's a
  contrived input, and it belongs with the shared external-id validation,
  not with this alias fix.

**Round 6, 7 findings (under the scope rule), all accepted:**
- Phase 1's single dependency path (the handler-plus-dependency shape
  duplicated the error);
- Java uses `documents().getApiClient()` at call time;
- README null `values` on a `partial` result;
- batch G saves the accepted id before polling;
- three Phase 3 parity points (C# connection errors, PHP `http_errors`, PHP
  empty `endUserId`). Phase 3 now needs its own plan and review loop, so
  further Phase 3 detail belongs there.

**Round 7, 3 findings, all accepted:**
- `CreditPolicy` is kept ahead of uniqueness, with a zero-balance 429 test;
- the batch G option for saving the id is qualified for TypeScript and
  Python, whose generated submit still joins the types;
- each displayed README and snippet field is guarded against null.

**Round 8, 3 findings, all accepted:**
- the zero-balance test asserts the uniqueness lookup never ran;
- batch G can save the id without a new release (zero-timeout resume),
  listed as an option;
- the manual console README sync is a release step.

**Round 9, 4 findings, all accepted:**
- the console TypeScript snippet's 404 URL;
- the `/requests/user/web` raw-key 401 guard;
- Python's local `thinking="false"` validation guard;
- the README fixture order with a known header total.

**Round 10, 1 finding, accepted:** the five SDK READMEs' URL examples
(synced verbatim into the console's downloadable guides) still point at
`example.com`; they now use the versioned sample URL.

**Round 11, 3 findings:**
- Accepted: the TypeScript smoke's declared MIME type must change with the
  PNG fixture, and `meta.contentType` is asserted.
- Accepted: the Python URL README block must call `asyncio.run(from_url())`
  and is run once.
- Accepted in part: running the copied console snippet as a check needs a
  production key after release, because the snippets use the SDK's
  production default.
- Rejected in part: showing the console's own API origin in the snippets.
  - Customers only use the production console, where the default is right.
  - Only the internal staging console is affected, and it was like this
    before this plan.
  - The console change belongs on its own, not in a fix for multipart and
    URL bugs.

**Round 12: no findings.** The review loop is closed.

**Rejected:** canonicalising a re-spelled tutorial UUID on the backend
(round 3 #4).
- It's pre-existing.
- It needs someone to deliberately re-type the attempt UUID in another
  spelling.
- The guided examples send the id exactly as the API returns it.
- This plan doesn't change how ids are canonicalised.
