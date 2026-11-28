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
2. **Fix** `get_external_id_from_any`. The policy (uniqueness, idempotency)
   and the handler must always see the same id.
   - Today, for a JSON request, the reader returns the query `external_id`
     before it looks at the body (`utils.py:1477`). The handler, though,
     processes the DTO's body id (`router.py:519`). So `?external_id=A` with
     body `B` checks uniqueness on A and processes B. A matching hash and
     type set can then hand back A's earlier correlation.
   - **JSON requests:** the body is the source of truth. Read `externalId`
     and `external_id`.
     - If both body keys are present and differ, raise the existing
       `UnprocessableError` naming both keys.
     - If a query `external_id` is also present and differs from the body
       id, raise the same error.
     - Never pick one silently.
   - **Form and multipart requests:** precedence is unchanged (form field,
     then query).
3. **More tests:**
   - snake_case JSON still works;
   - both body keys with the same value work;
   - different body keys give the 422;
   - a query id that differs from the body id gives the 422, and a matching
     one works;
   - a missing id still gives the existing 422;
   - multipart behaviour is unchanged;
   - an idempotent replay (same id, same file and types) through the route
     returns the first request's correlation. This checks that the policy and
     the handler used the same id.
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

### Test standard for every language

Every wire test captures the bytes that would go on the network, not a
DTO or a fake API. Assert each multipart part's name and value individually:
- two bare `extraction_types` parts, each holding one value, in order;
- `model_type` and `template_id` as plain text;
- booleans as `true` and `false`, including an explicit `false`;
- options left out are not sent at all;
- the file's filename and MIME type are unchanged;
- for URL uploads, the serialized JSON body carries `externalId`.

Each new test must fail on the current code before the fix (prove it by
running it against `main`).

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
  - response handling through the generated response map (`202`, typed
    `422`, and the `500` failed-result body) and the generated exception
    types;
  - the same tolerant model parsing the poll path uses.
- Change only the multipart representation. The serializer joins the list
  (`csv`, `api_client.py:499-502`), and `rest.py:161` builds a dict that
  would keep only the last value even with `multi`. Repeated
  `extraction_types` must reach HTTPX as a list of pairs, and HTTPX
  supplies the boundary.
  - Preferred: a helper-owned `RESTClientObject` (or request hook) that
    sends the list of pairs, used for this one call.
  - Pick the smallest mechanism that keeps every point above. Record the
    choice in the code comment and in `config/README.md`.
- **Move the tests to the new boundary.** The polling and error tests inject
  a fake at the generated operation (`tests/test_helpers.py:98`). Keep
  their coverage, and add tests at `httpx.MockTransport`:
  - a `202` submit followed by polling;
  - a typed `422`;
  - a `500` failed-result body, with exactly one submit;
  - the standard wire assertions, plus host, API key and SDK user agent.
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
  injected, and keep that client's OkHttp client and interceptors. If that
  can't be done cleanly, document that multipart callers must inject a
  `GeminaApiClient`, and narrow the changelog claim to match. Decide during
  implementation and record it.
- **Wire tests**, for both the default and an injected plain `ApiClient`:
  - the standard assertions;
  - each scalar part's media type;
  - the URL body serialized through Gson, not inspected as a DTO
    (`GeminaClientTest.java:252` checks the DTO today).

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
- **`config/README.md`:** correct the multipart note. All five helpers build
  the file multipart themselves. The generated methods stay wrong in all
  five, and Phase 3 covers that.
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
  - `sdks/typescript/package.json` and its `package-lock.json` root version;
  - `packages/elements/package.json` and its `package-lock.json` root
    version;
  - `sdks/python/pyproject.toml` and `sdks/python/src/gemina/_version.py`;
  - `sdks/java/pom.xml` and the Java README's `<version>`;
  - the C# and PHP manifests and version constants;
  - `sdks/typescript/src/version.ts` and `packages/elements/src/version.ts`.

  Run the workflow's check commands locally against that commit before
  tagging.
- Each README: show a two-type example where the quickstart shows one, if
  that's clearer.

### 2f. Smoke runs

- **Fix the key leak first.** `tools/smoke.py:43` builds
  `docker run -e GEMINA_API_KEY=<value>` and prints the whole command (and a
  failed run prints it again). Forward variables by name (`-e GEMINA_API_KEY`)
  so values never reach the log.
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
- `git diff main --stat -- 'sdks/**/generated/**' sdks/php/lib` is empty,
  which proves no generated code changed.
- `generate.py --check` on a clean checkout of the implementation commit,
  as CI runs it. It reports every modified file under `sdks/`, so it can't
  run on a dirty tree.
- Prod-ready, then the Astra loop until clean.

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
- filename and MIME type for named and anonymous streams (C#'s generated
  writer names a non-`FileStream` `no_file_name_provided` and sends no MIME
  type, `Generated/Client/ApiClient.cs:378`);
- failed-result mapping;
- tolerant response parsing (`DocumentTransport.cs:152, 330`).

When that holds, removing C# `DocumentTransport`'s multipart half, Java's
list conversion and PHP's `MultipartStream` consolidates five workarounds
into one generation rule.

Higher risk, since it means five template sets to maintain across generator
upgrades. Not required for batch G.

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
   - the C# and Java snippets there pass `ExtractionTypeModel`, but both
     helpers take `UploadExtractionTypeEnum` (`GeminaClient.cs:342`,
     `GeminaClient.java:385`), so the copied snippets don't compile. Fix
     both and compile them against the published packages.
   - `public/docs/README_sdk_*.md` are synced copies of the READMEs.
   - The console's own `@gemina/sdk` dependency (`^0.8.0`) is never imported
     by its code; the SDK appears only in snippet text. Leave it.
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
   - Include a rerun with the same id in batch G's real runs.

## Staging state left by the investigation

- **contract:** its FileTag guide completed through the TypeScript SDK run.
- **bill3:** a new bills guide, ready, with no call recorded.
- Two new probe keys, both named "Batch G probe key".
- The Java 422 runs processed nothing.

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
The console never imports the package; the SDK appears only as text inside
copy-paste snippets.
