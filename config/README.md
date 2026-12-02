# Generator decisions (Phase B2 evaluation, 2026-07-04)

**Pinned generator:** `openapitools/openapi-generator-cli:v7.23.0`
(digest `sha256:5ffccd3b0d4ac57eac443e1c9b3e2f2bb7f0a21ffe6c6701f3690d7edc78bf2d`).
`latest` was a 7.24.0-SNAPSHOT — never pin a snapshot.

**OpenAPI 3.1:** all five generators consumed the FastAPI-emitted 3.1 spec
directly (the generator prints a "3.1 support is beta" warning; harmless).
No 3.0 down-convert step is needed. `tools/generate.py` retains a
`downconvert` config hook per language in case a future generator regresses.
C# gets the 3.1 spec after one transform (`optional_nullable_enum_refs`, see
"C# required nullable enums" below).

Every choice below was validated by: generate → compile in Docker → (Python)
live smoke call against production.

| Language | Generator / flavor | Why |
|----------|--------------------|-----|
| TypeScript | `typescript-fetch` | Zero runtime deps (native `fetch`), browser + Node ≥18, tree-shakeable. `typescript-axios` would add a dependency for no gain. |
| Python | `python` + `library=httpx` | Fully async client (matches the SDK's async-first design), modern httpx transport, pydantic v2 models. `urllib3` flavor is sync-only; `asyncio` flavor pulls aiohttp. |
| C# | `csharp` + `library=restsharp`, `targetFramework=netstandard2.0` | The classic, stable client surface (`Configuration` + `*Api`). `httpclient` flavor is marked *experimental* by the generator; `generichost` forces DI-style consumption that hurts quickstart simplicity. netstandard2.0 reaches .NET Framework 4.6.2+ and every modern .NET. |
| Java | `java` + `library=okhttp-gson` | The generator's default and most battle-tested flavor. Sync calls fit the blocking-with-timeout helper design. |
| PHP | `php` (Guzzle-based) | Only maintained PHP flavor. Single `Gemina\Sdk` namespace (generated `lib/` + hand-written `src/` map to the same prefix via PSR-4 array). |

**Known benign generator warnings:** `datatypeWithEnum from ExtractionTypeModel null`
(enums still generate correctly in every language — verified), and the 3.1-beta notice.

**Layout rule:** generated code is copied into a dedicated wiped directory per
package (`copy` rules in `languages.json`); package manifests
(package.json / pyproject.toml / csproj / pom.xml / composer.json) are
**hand-written** and own dependencies + version. Generator-emitted manifests
are discarded (`exclude` rules) — when regenerating with a bumped generator,
re-diff its manifest against ours for new dependencies.

**User-agent:** static `gemina-sdk-<lang>` via `httpUserAgent` where the
generator supports it (server-side languages); the hand-written client facade
upgrades it to `gemina-sdk-<lang>/<package-version>`. TypeScript sends no
custom UA (browsers forbid overriding it).

**Spec pipeline note:** the poll endpoint's 202-with-body branch is *declared*
in the spec (gemina-api-v2 PR #199) — that is what lets every generated client
deserialize in-flight poll responses. If a regenerated client suddenly fails to
read in-flight polls (C#: `ApiException` with status 202 and the body, since
0.19.0; it used to return null), check that the frozen spec still declares 202.

**Known generator defects contained in the hand-written layer** (do NOT try to
fix these by editing generated code):

- **Multipart form fields** (`extraction_types` and scalar options): every
  generator serializes them wrongly in some way, which the API rejects with a
  422. typescript-fetch and python join the list into one comma-separated
  value; C# (restsharp) sends CSV (sync) or a JSON list (async); Java
  (okhttp-gson) JSON-encodes list items and scalars (`"velox"`); PHP uses
  bracket names. Each helper contains it differently:
  - **C# and PHP**: the helpers build the file multipart themselves, one bare
    `extraction_types` part per value and scalars as plain text.
  - **TypeScript**: `processDocument` keeps the generated
    `createDocumentProcessingRequest` and rewrites its `FormData` through
    `initOverrides`, one part per type.
  - **Python**: `process_document` calls the generated operation through a
    per-call view of the shared `ApiClient` (`_ListFormApiClient`,
    `helpers.py`) whose `param_serialize` drops the `csv` format of list form
    fields and writes booleans as `true`/`false`. HTTPX then sends one part
    per value. Validation, auth, headers, timeout, the pooled client and the
    response handling stay on the generated path.
  - **Java**: `GeminaApiClient`'s writer sends every form value as its own
    plain-text part, which fixes the helper and direct `client.documents()`
    file calls on the default client. `GeminaClient.documents()` also
    overrides the `/api/v1/documents/requests` call builder, so
    `processDocument` and `createDocumentProcessingRequest*` are correct with
    an injected plain generated `ApiClient` too. A client whose own
    `buildRequestBodyMultipart` returns something other than a
    `MultipartBody` (a progress wrapper, say) owns its encoding and is sent as
    it builds it, and a `buildCall` override on a plain client is not kept;
    extend `GeminaApiClient` for either. With a plain generated `ApiClient`, the other
    document file routes (`/requests/user`, `/uploads`, `/uploads/user`) still
    send JSON-encoded values; inject a `GeminaApiClient` for those.

  Direct generated multipart calls stay wrong in TypeScript, Python, C# and
  PHP. Fixing the generated methods is a separate decision (Phase 3 of
  `docs/plans/2026-11-28-multipart-lists-and-url-external-id.md`).
- **C# generated multipart: file parts and fileless requests.** Two fixes on
  the generated `ApiClient`, for every generated multipart operation
  (resume, FileTag, the document routes, templates); the form-field encoding
  above is unchanged:
  - **File parts** (`config/templates/csharp/ApiClient.mustache`): the stock
    writer called `AddFile` with no content type (every part went out as
    `application/octet-stream`), named a non-`FileStream` part
    `no_file_name_provided`, and wrote a non-ASCII name only as RFC 2047
    `filename="=?utf-8?B?…?="`, which the API stores literally. The override
    resolves the type and a missing name with the helpers'
    `MediaTypeResolver` (recognised bytes win over the extension; an unnamed
    stream becomes `document` plus the sniffed extension) and passes
    `DisableFilenameStar = false`, so RestSharp also writes
    `filename*=utf-8''…`, which the API prefers. The helper transports pass
    the same option. The file is the v7.23.0 original with only that writer
    block changed: re-copy and re-apply it when the generator is bumped.
  - **Fileless requests** (`Helpers/ApiClientInterceptors.cs`): a hand-written
    half of the generated `partial class ApiClient` implements its
    `InterceptRequest` hook, which runs just before sending on the path sync
    and async calls share. A multipart request with no files and no form or
    body parameters (resume with no file) would go out as RestSharp's
    zero-part body, which the API answers with a 400. The hook turns
    `AlwaysMultipartFormData` off and removes the multipart Content-Type, so
    it goes out with no body; an empty body under a boundary-less multipart
    type would also be a 400. Auth, operation servers, retry policies and
    `WithHttpInfo` results stay on the generated path.
- **C# typed calls never return `null`.** Two fixes on the generated client,
  for every typed operation:
  - **No response** (`ApiClient.mustache`): one added call, right after the
    response arrives and before any conversion, to the hand-written
    `Helpers/GeneratedResponses.cs` `ThrowIfNoResponse`. RestSharp keeps a
    DNS, TLS, connect, timeout or cancellation failure in `ErrorException`
    with status 0, and the default exception factory acts only from 400, so
    a typed call returned `null` and `WithHttpInfo` a status-0 response. The
    exception is now rethrown with its stack kept (`ApiException(0)` when
    there is none). `DocumentTransport` and `FileTagTransport` use the same
    helper.
  - **Undecodable bodies** (`config/templates/csharp/api.mustache`, the
    v7.23.0 original with only its two `return localVarResponse.Data;` lines
    changed; re-copy and re-apply it when the generator is bumped): RestSharp
    leaves `Data` null for a 2xx body the model can't read (HTML, an empty
    body, a rejected value). Every typed call now returns through
    `GeneratedResponses.RequireData`, which throws `ApiException` with the
    status, the raw body, the headers and RestSharp's `ErrorText`.
    `WithHttpInfo` is unchanged and still returns such a response as read,
    which `SubmitDocumentAsync` relies on. A 3xx is never a result either:
    `RequireData` throws the `ApiException` the exception factory, which
    acts only from 400 up, would have built (HttpClient follows a 3xx with a
    `Location`, so only one without gets there).
  - **Union results** (`ApiClient.mustache`; `ResponseChangePlan` and the
    other `AbstractOpenAPISchema` types): the stock client rethrew the
    union's `FromJson` `InvalidDataException` before it built the
    `ApiResponse`, so `WithHttpInfo` lost the status, headers and body. The
    override catches that one exception, leaves `Data` null and puts its
    message in `ErrorText`, so a union-typed call behaves like every other
    typed call.
- **Java generated multipart: file parts and fileless requests.**
  `GeminaApiClient` (so the default client only; a plain injected `ApiClient`
  keeps the generated behaviour) fixes three more things for every generated
  multipart operation:
  - **Filename:** the stock file hook builds the part header with
    `Headers.of`, which throws on a non-ASCII name before sending. The
    override adds the part with `addFormDataPart(key, file.getName(), …)`, so
    OkHttp writes the name as raw UTF-8, which the API reads.
  - **Part type:** `guessContentTypeFromFile` checks the final extension
    against a table mirroring the API's formats
    (gemina-api-v2 `src/app/common/media/formats.py`) before the JDK lookup,
    which lacks HEIC/HEIF/AVIF and reads `#` as a URL fragment. It stays
    overridable and gets the original `File`.
  - **Fileless requests:** with no form values (resume with no file),
    `buildRequestBodyMultipart` sends the closing delimiter alone under its
    own boundary; OkHttp refuses to build a form with no parts.
- **PHP generated multipart and send options**
  (`config/templates/php/api.mustache`). The file is the v7.23.0 original
  with two edits; re-copy and re-apply them when the generator is bumped.
  - **File parts:** the generated `FormDataProcessor` opens an
    `SplFileObject` by its resolved path, and Guzzle names and types the part
    from that path, so a symlink went out under its target's name. For an
    `SplFileObject` argument, the override adds the part's `filename` (the
    basename of the path the caller opened; `./0` for a file named `0`, which
    Guzzle would read as no name) and, for an extension the API accepts, its
    `Content-Type`. The bytes still come from the resolved path. Both come
    from the hand-written `src/UploadPart.php`, whose extension table mirrors
    gemina-api-v2 `src/app/common/media/formats.py`; the helper's file submit
    uses it too. A raw `fopen()` resource keeps Guzzle's own handling.
  - **Send options:** `createHttpClientOption()` (debug stream, client
    certificate and key) delegates to the hand-written
    `src/HttpClientOptions.php`, which the facade's own sends
    (`processDocument`'s file submit and `sendRaw()`) also use.
  - `basename()` was checked under non-UTF-8 `LC_CTYPE`s (C, ISO-8859-1,
    ISO-8859-8, Shift JIS, GB18030, Big5): PHP 8 leaves UTF-8 names intact.
- **PHP enum-reference PHPDoc** (`config/templates/php/model_generic.mustache`,
  the v7.23.0 original with only the accessors' doc types changed; re-copy
  and re-apply it when the generator is bumped). The stock template
  documented a property that is a `$ref` to a string enum with the enum's
  constants class (`@return \Gemina\Sdk\Model\ResponseStatus`), but the
  serializer passes the getter the matched string, or the unknown sentinel,
  so PHPStan refused ordinary caller code (`(string) $result->getStatus()`,
  `=== ResponseStatus::FAILED`). The override documents the getter as
  `string`, with `|null` only when the property is optional or nullable, and
  the setter as `string` (`string|null` when optional or nullable). An array
  of them is `string[]|null` on the getter, always: a required array is still
  null on a fresh model (`AddExtractionsInDTO::getExtractionTypes()`), and
  `string[]` on the setter. `openAPITypes` keeps the
  enum class, so values are still checked and an unknown one still reads as
  the sentinel. A caller-code probe (`sdks/php/tests/phpstan`) is analysed at
  level 9 in CI (`phpstan.neon.dist`).
- **typescript-fetch DOM-only types** (`config/templates/typescript/runtime.mustache`,
  the v7.23.0 original with only these type edits; re-copy and re-apply it
  when the generator is bumped). The stock runtime types `credentials` as
  `RequestCredentials` and `FetchAPI` as `WindowOrWorkerGlobalScope['fetch']`,
  which only the DOM lib declares, so the published `.d.ts` failed (TS2304)
  in a Node project without it. The override spells both with types Node's
  globals also declare: `RequestInit['credentials']`, and the DOM's fetch as
  a method signature (`typeof fetch` would be an overload set compared
  strictly, which the runtime's own middleware fetch fails). CI type-checks
  the npm-packed package, imported as `@gemina/sdk`, as a Node consumer (ESM
  and CommonJS, `NodeNext` and `Node16`) and as a browser consumer
  (`sdks/typescript/test/types-consumer/check.mjs`).
- **PHP method names** (`operationIdNameMappings` in `config/php.json`): the
  PHP generator adds an `…Async` promise method for every operation, so
  `generate_template` and the API's `generate_template_async` both became
  `generateTemplateAsync`, and `TemplatesApi` failed to load. The two queued
  operations are named `generateTemplateQueued` and
  `generateTemplateFromUrlQueued` instead. No other PHP API class has a
  colliding name.
- **PHP on guzzlehttp/psr7 1.x:** `composer.json` allows it, but Composer
  blocks every 1.x release for advisories, so it can't be resolved live.
  `tools/php_psr7_v1` holds a reviewed, test-only lockfile (Guzzle 7.8.2,
  PSR-7 1.9.1, the newest pair that allows 1.x) that CI's `php-psr7-v1` job
  uses to run `tests/MultipartWireTest.php` alone.
- **Python part types:** the generated client types each file part with the
  strict `mimetypes.guess_type`, whose table varies by Python version and
  platform (3.12 has `.webp` only as a non-strict type; no version has
  `.hif`; HEIC/HEIF/AVIF come from the system's MIME files where there are
  any). `helpers.py` registers the API's format table
  (gemina-api-v2 `src/app/common/media/formats.py`) with `mimetypes.add_type`
  at import, so every generated upload and the helper's own submit type parts
  the same way. TypeScript takes the type of the caller's `Blob`/`File`; C#
  resolves it with `MediaTypeResolver`.
- **C# required nullable enums**: for a property that is in `required` AND
  typed `anyOf [$ref-to-enum, null]`, the csharp generator emits a
  NON-nullable enum (`PurgeReasonModel`), and a null in the payload then
  silently nulls the whole deserialized object. The same property outside
  `required` generates as `PurgeReasonModel?`. 3.0 down-convert with
  `nullable: true` (`allOf`-wrapped or `$ref`-sibling) did not help.
  Fix: the C#-only spec transform `optional_nullable_enum_refs` in
  `tools/generate.py` (enabled by `"optional_nullable_enum_refs": true` in
  `languages.json`) drops every such property from `required` before
  generating, writing `.build/<spec>-csharp.json`. On the current spec it
  touches exactly `purgeReason` on `ExtractionMetaOutDTO` and
  `ExtractionViewMetaOutDTO` (the run logs each one). It is per language
  because the others already read these fields as nullable, and dropping
  `required` API-side would loosen their models. The cost:
  `DataMember.IsRequired` is gone, so a response that omits `purgeReason`
  reads as null, the same as an explicit `null`; the API always sends the
  key. The generated poll (`client.Documents`, `new DocumentApi(cfg)`) and
  the helpers' reader (`DocumentTransport`, `GetProcessingResultAsync`) both
  read `purgeReason: null` as null. The helpers' reader still differs in
  its error mapping (a `failed` result served as a 500 throws
  `GeminaProcessingException`) and reads unknown enum values (below).
- **typescript-fetch bearer tokens**: the oauth2 template sends `accessToken`
  verbatim (no `Bearer ` prefix); the TS facade prepends it.
- **Unknown enum values** (`enumUnknownDefaultCase: true` in the Python, C#,
  Java and PHP configs): every enum gains an `UNKNOWN_DEFAULT_OPEN_API` case so
  a string the API adds to an enum later does not fail a whole response; a
  number, object or array where an enum belongs is still refused. The option
  alone only maps unknown values in Java (which also coerced numbers to
  strings first) and in PHP's inline-enum setters. The rest is contained here:
  `config/templates/python` (`model_enum.mustache` adds a string-only
  `_missing_`, `model_generic.mustache` maps inline enums instead of raising),
  `config/templates/php/ObjectSerializer.mustache` (maps a string instead of
  throwing, and checks an inline enum's raw value before the string coercion
  would turn 42 into "42"; it also turns a date-time `DateTime` can't read
  into an `InvalidArgumentException` chaining DateTime's own error, which is
  `DateMalformedStringException` on PHP 8.3 and a bare `Exception` on 8.1, so
  the helpers catch one type for every body the models reject), `config/templates/java/libraries/okhttp-gson`
  (both enum templates refuse a value that is not a JSON string, and map an
  unknown string even for a nullable enum, where the stock template returned
  null), and the C# helper's
  `UnknownEnumValueContractResolver` (strings only; integers refused), which
  polling, webhooks and every group the C# facade builds read with (the facade
  sets it on each group's own ApiClient; a group constructed by hand keeps the
  generator's strict settings). typescript-fetch checks no value's JSON type
  at all (not for enums, not for any field): it keeps an unknown string, and
  also a number, object or array, as sent. Adding enum-only checks there would
  be inconsistent, so it is documented instead (contract section 6 and the
  TypeScript README).
  The five template files are copies of the v7.23.0 originals with those
  edits only: re-copy and re-apply them when the generator is bumped.
- **Java datetime parsing**: the API emits naive datetimes (`servedAt` without
  offset); the Java facade installs a lenient `OffsetDateTime` formatter.
  Root-cause fix belongs API-side (timezone-aware serialization).
