import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  Configuration,
  DocumentApi,
  EnterpriseApi,
  GeminaClient,
  GeminaError,
  GeminaIndexingError,
  GeminaProcessingError,
  GeminaTimeoutError,
  ResponseError,
  RetrievalApi,
  ResponseStatus,
  type DocumentProcessingResultOutDTO,
  type DocumentSource,
  type GeminaClientOptions,
  type InitOverrideFunction,
  type ProcessDocumentOptions,
  type QueryMetaDTO,
  type RetrievalQueryRequest,
  type UploadExtractionTypeEnum,
  WebhooksApi,
} from '../src/index';

const CORRELATION_ID = 'corr-123';

function makeResult(
  status: ResponseStatus,
  correlationId: string | null = CORRELATION_ID,
): DocumentProcessingResultOutDTO {
  return {
    status,
    data: null,
    meta: { correlationId },
  };
}

interface FakeCalls {
  submitFile: unknown[];
  submitWeb: unknown[];
  polls: Array<{ correlationId: string }>;
}

/**
 * Fake at the generated-API boundary: implements only the three DocumentApi
 * methods the helper uses. `submitResult` is returned from either submit
 * endpoint; `pollResults` are returned in order (last one repeats forever).
 */
function makeFakeDocuments(
  submitResult: DocumentProcessingResultOutDTO,
  pollResults: DocumentProcessingResultOutDTO[],
): { documents: DocumentApi; calls: FakeCalls } {
  const calls: FakeCalls = { submitFile: [], submitWeb: [], polls: [] };
  const fake = {
    async createDocumentProcessingRequest(params: unknown) {
      calls.submitFile.push(params);
      return submitResult;
    },
    async createWebDocumentProcessingRequest(params: unknown) {
      calls.submitWeb.push(params);
      return submitResult;
    },
    async getDocumentProcessingResultByCorrelationId(params: { correlationId: string }) {
      calls.polls.push(params);
      const index = Math.min(calls.polls.length - 1, pollResults.length - 1);
      const result = pollResults[index];
      if (result === undefined) {
        throw new Error('fake DocumentApi: no poll results configured');
      }
      return result;
    },
  };
  return { documents: fake as unknown as DocumentApi, calls };
}

function makeClient(documents: DocumentApi): GeminaClient {
  return new GeminaClient('test-api-key', 'https://api.example.test', {
    apis: { documents },
  });
}

/** Instant fake sleep that records every requested wait (in seconds). */
function makeFakeSleep(): { sleepFn: (seconds: number) => Promise<void>; waits: number[] } {
  const waits: number[] = [];
  return {
    waits,
    sleepFn: async (seconds: number) => {
      waits.push(seconds);
    },
  };
}

const EXTRACTION_TYPES: UploadExtractionTypeEnum[] = ['invoice_headers'];
const BLOB_SOURCE = new Blob(['fake-image-bytes'], { type: 'image/png' });

// Minimal ISO-BMFF prefix: box size + 'ftyp' + major brand. Untyped return:
// `new Uint8Array([...])` infers Uint8Array<ArrayBuffer>, which BlobPart
// requires (a bare `Uint8Array` annotation widens to ArrayBufferLike).
const ftypBytes = (brand: string) =>
  new Uint8Array([
    0x00, 0x00, 0x00, 0x18,
    ...'ftyp'.split('').map((c) => c.charCodeAt(0)),
    ...brand.split('').map((c) => c.charCodeAt(0)),
    0x00, 0x00, 0x00, 0x00,
  ]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('GeminaClient.processDocument', () => {
  it('happy path: submit, two non-terminal polls, then success', async () => {
    const success = makeResult(ResponseStatus.Success);
    const { documents, calls } = makeFakeDocuments(makeResult(ResponseStatus.Pending), [
      makeResult(ResponseStatus.InProcess),
      makeResult(ResponseStatus.InProcess),
      success,
    ]);
    const { sleepFn, waits } = makeFakeSleep();

    const result = await makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, {
      sleepFn,
      random: () => 0.5,
    });

    expect(result).toBe(success);
    expect(result.status).toBe(ResponseStatus.Success);
    // Submitted once via the file endpoint, never via the web endpoint.
    expect(calls.submitFile).toHaveLength(1);
    expect(calls.submitWeb).toHaveLength(0);
    // Polled with the correlationId from the submit response, once per wait.
    expect(calls.polls).toHaveLength(3);
    for (const poll of calls.polls) {
      expect(poll.correlationId).toBe(CORRELATION_ID);
    }
    expect(waits).toHaveLength(3);
  });

  it('passes file, extraction types and options through to the submit endpoint', async () => {
    const { documents, calls } = makeFakeDocuments(makeResult(ResponseStatus.Success), []);

    await makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, {
      externalId: 'my-external-id',
      endUserId: 'end-user-7',
      thinking: true,
    });

    expect(calls.submitFile).toHaveLength(1);
    expect(calls.submitFile[0]).toMatchObject({
      file: BLOB_SOURCE,
      extractionTypes: EXTRACTION_TYPES,
      externalId: 'my-external-id',
      endUserId: 'end-user-7',
      thinking: true,
    });
  });

  it('auto-generates an externalId when none is provided', async () => {
    const { documents, calls } = makeFakeDocuments(makeResult(ResponseStatus.Success), []);

    await makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES);

    const params = calls.submitFile[0] as { externalId: string };
    expect(typeof params.externalId).toBe('string');
    expect(params.externalId.length).toBeGreaterThan(0);
  });

  it('terminal failed poll throws GeminaProcessingError carrying the result', async () => {
    const failed = makeResult(ResponseStatus.Failed);
    failed.errors = [{ code: 'processing_error', message: 'boom' }];
    const { documents } = makeFakeDocuments(makeResult(ResponseStatus.Pending), [failed]);
    const { sleepFn } = makeFakeSleep();

    const promise = makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, {
      sleepFn,
      random: () => 0.5,
    });

    await expect(promise).rejects.toBeInstanceOf(GeminaProcessingError);
    await expect(promise).rejects.toBeInstanceOf(GeminaError);
    const error = (await promise.catch((e: unknown) => e)) as GeminaProcessingError;
    expect(error.result).toBe(failed);
    expect(error.result.errors).toEqual([{ code: 'processing_error', message: 'boom' }]);
  });

  it('already-failed submit response throws without polling', async () => {
    const failed = makeResult(ResponseStatus.Failed);
    const { documents, calls } = makeFakeDocuments(failed, []);

    await expect(
      makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES),
    ).rejects.toBeInstanceOf(GeminaProcessingError);
    expect(calls.polls).toHaveLength(0);
  });

  it('already-terminal submit response (partial) returns without polling', async () => {
    const partial = makeResult(ResponseStatus.Partial);
    const { documents, calls } = makeFakeDocuments(partial, []);

    const result = await makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES);

    expect(result).toBe(partial);
    expect(calls.polls).toHaveLength(0);
  });

  it('timeout: never-terminal polls throw GeminaTimeoutError with correlationId and lastResult', async () => {
    const { documents, calls } = makeFakeDocuments(makeResult(ResponseStatus.Pending), [
      makeResult(ResponseStatus.InProcess),
    ]);
    const { sleepFn } = makeFakeSleep();

    // random=0.5 -> jitter factor 1.0 -> waits 2, 3, 4.5, ...
    // timeout 7s: waits 2 (total 2) and 3 (total 5) each end in a poll; the
    // third wait is capped at the 2s left, and no poll follows it.
    const promise = makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, {
      timeoutSeconds: 7,
      sleepFn,
      random: () => 0.5,
    });

    await expect(promise).rejects.toBeInstanceOf(GeminaTimeoutError);
    const error = (await promise.catch((e: unknown) => e)) as GeminaTimeoutError;
    expect(error.correlationId).toBe(CORRELATION_ID);
    expect(error.lastResult?.status).toBe(ResponseStatus.InProcess);
    expect(calls.polls).toHaveLength(2);
  });

  it('backoff schedule: waits grow x1.5 from 2.0, capped at 15.0 (jitter factor pinned to 1.0)', async () => {
    const terminalAfter = 8;
    const pollResults = [
      ...Array.from({ length: terminalAfter - 1 }, () => makeResult(ResponseStatus.InProcess)),
      makeResult(ResponseStatus.Success),
    ];
    const { documents } = makeFakeDocuments(makeResult(ResponseStatus.Pending), pollResults);
    const { sleepFn, waits } = makeFakeSleep();

    await makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, {
      sleepFn,
      random: () => 0.5, // jitter factor = 0.8 + 0.4 * 0.5 = 1.0
    });

    const expected = [2.0, 3.0, 4.5, 6.75, 10.125, 15.0, 15.0, 15.0];
    expect(waits).toHaveLength(expected.length);
    waits.forEach((wait, i) => {
      expect(wait).toBeCloseTo(expected[i]!, 9);
    });
  });

  it('backoff jitter stays within [0.8, 1.2] of the nominal schedule', async () => {
    const terminalAfter = 10;
    const pollResults = [
      ...Array.from({ length: terminalAfter - 1 }, () => makeResult(ResponseStatus.InProcess)),
      makeResult(ResponseStatus.Success),
    ];
    const { documents } = makeFakeDocuments(makeResult(ResponseStatus.Pending), pollResults);
    const { sleepFn, waits } = makeFakeSleep();

    // Deterministic pseudo-random sequence spanning [0, 1).
    let seed = 42;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };

    await makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, {
      timeoutSeconds: 10_000,
      sleepFn,
      random,
    });

    let nominal = 2.0;
    for (const wait of waits) {
      expect(wait).toBeGreaterThanOrEqual(0.8 * nominal - 1e-9);
      expect(wait).toBeLessThanOrEqual(1.2 * nominal + 1e-9);
      nominal = Math.min(nominal * 1.5, 15.0);
    }
    expect(waits).toHaveLength(terminalAfter);
  });

  it('URL source routes to the web endpoint with the same fields', async () => {
    const { documents, calls } = makeFakeDocuments(makeResult(ResponseStatus.Pending), [
      makeResult(ResponseStatus.Success),
    ]);
    const { sleepFn } = makeFakeSleep();

    const result = await makeClient(documents).processDocument(
      { url: 'https://example.com/invoice.pdf' },
      EXTRACTION_TYPES,
      { externalId: 'web-doc-1', sleepFn, random: () => 0.5 },
    );

    expect(result.status).toBe(ResponseStatus.Success);
    expect(calls.submitFile).toHaveLength(0);
    expect(calls.submitWeb).toHaveLength(1);
    expect(calls.submitWeb[0]).toMatchObject({
      webDocumentUploadInDTO: {
        url: 'https://example.com/invoice.pdf',
        externalId: 'web-doc-1',
        extractionTypes: EXTRACTION_TYPES,
      },
    });
  });

  it('rejects an empty extractionTypes list', async () => {
    const { documents } = makeFakeDocuments(makeResult(ResponseStatus.Success), []);

    await expect(makeClient(documents).processDocument(BLOB_SOURCE, [])).rejects.toBeInstanceOf(
      GeminaError,
    );
  });

  it('non-terminal submit response without correlationId throws GeminaError', async () => {
    const { documents } = makeFakeDocuments(makeResult(ResponseStatus.Pending, null), []);

    const promise = makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES);
    await expect(promise).rejects.toBeInstanceOf(GeminaError);
    await expect(promise).rejects.not.toBeInstanceOf(GeminaTimeoutError);
    await expect(promise).rejects.not.toBeInstanceOf(GeminaProcessingError);
  });
});

// Node 18 has a global Blob but no global File: normalization can't wrap
// there and must pass blobs through unchanged. Tests asserting wrapping (or
// constructing File sources) only run where File exists; the degraded
// behavior has its own suite below.
const HAS_FILE_GLOBAL = typeof File !== 'undefined';

async function submitAndGetFile(source: Blob): Promise<unknown> {
  const { documents, calls } = makeFakeDocuments(makeResult(ResponseStatus.Success), []);
  await makeClient(documents).processDocument(source, EXTRACTION_TYPES);
  expect(calls.submitFile).toHaveLength(1);
  return (calls.submitFile[0] as { file: unknown }).file;
}

describe.runIf(HAS_FILE_GLOBAL)('GeminaClient.processDocument — anonymous blob normalization', () => {
  it('bare HEIC Blob is submitted as a File named document.heic typed image/heic', async () => {
    const file = (await submitAndGetFile(new Blob([ftypBytes('heic')]))) as File;
    expect(file).toBeInstanceOf(File);
    expect(file.name).toBe('document.heic');
    expect(file.type).toBe('image/heic');
  });

  it('bare AVIF Blob is submitted as document.avif / image/avif', async () => {
    const file = (await submitAndGetFile(new Blob([ftypBytes('avif')]))) as File;
    expect(file.name).toBe('document.avif');
    expect(file.type).toBe('image/avif');
  });

  it('bare untyped PNG Blob is submitted as document.png / image/png', async () => {
    const file = (await submitAndGetFile(new Blob([PNG_BYTES]))) as File;
    expect(file.name).toBe('document.png');
    expect(file.type).toBe('image/png');
  });

  it('a File that already has a name and type passes through as the same object', async () => {
    const source = new File([PNG_BYTES], 'invoice.png', { type: 'image/png' });
    const file = await submitAndGetFile(source);
    expect(file).toBe(source); // fast path: allocation-free
  });

  it('a File with an empty type gains the sniffed type but keeps its name', async () => {
    const source = new File([ftypBytes('heic')], 'photo.heic');
    const file = (await submitAndGetFile(source)) as File;
    expect(file.name).toBe('photo.heic');
    expect(file.type).toBe('image/heic');
  });

  it('a typed but nameless Blob gains a sniffed filename and keeps its declared type', async () => {
    const source = new Blob([PNG_BYTES], { type: 'image/png' });
    const file = (await submitAndGetFile(source)) as File;
    expect(file.name).toBe('document.png');
    expect(file.type).toBe('image/png');
  });

  it('a Blob declared application/octet-stream is re-sniffed like an untyped one', async () => {
    // octet-stream is what encoders default to when they know nothing — it
    // carries no information, so it must not survive as the declared type.
    const source = new Blob([ftypBytes('heic')], { type: 'application/octet-stream' });
    const file = (await submitAndGetFile(source)) as File;
    expect(file.name).toBe('document.heic');
    expect(file.type).toBe('image/heic');
  });

  it('an unrecognized bare Blob still submits, unchanged', async () => {
    const source = new Blob(['not any known format']);
    const file = await submitAndGetFile(source);
    expect(file).toBe(source); // historical behavior preserved
  });

  it('a sequence-brand (msf1) Blob is NOT mislabeled as a still image', async () => {
    // Burst containers are rejected by the API; an anonymous octet-stream
    // part yields a clean 415 instead of a confusing processing failure.
    const source = new Blob([ftypBytes('msf1')]);
    const file = await submitAndGetFile(source);
    expect(file).toBe(source);
  });
});

describe.runIf(!HAS_FILE_GLOBAL)(
  'GeminaClient.processDocument — no global File (Node 18 semantics)',
  () => {
    it('sniffable HEIC Blob still submits, unwrapped', async () => {
      const source = new Blob([ftypBytes('heic')]);
      expect(await submitAndGetFile(source)).toBe(source);
    });

    it('unrecognized Blob still submits, unwrapped', async () => {
      const source = new Blob(['not any known format']);
      expect(await submitAndGetFile(source)).toBe(source);
    });
  },
);

interface CapturedRequest {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  raw: string;
}

interface MultipartPart {
  name: string;
  filename: string | undefined;
  type: string | undefined;
  value: string;
}

/** One scripted HTTP answer: status, raw body and extra headers. */
interface ScriptedReply {
  status: number;
  body: string;
  headers?: Record<string, string>;
}

/**
 * Runs `run` against a local node:http server that answers the requests, in
 * order, with `replies` (the last one repeats), and records every request it
 * received. The server closes even when `run` rejects.
 */
async function withScriptedServer<T>(
  replies: ScriptedReply[],
  run: (baseUrl: string) => Promise<T>,
): Promise<{ outcome: T; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      // latin1 maps every byte to one char, so binary file bytes survive.
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        raw: Buffer.concat(chunks).toString('latin1'),
      });
      const reply = replies[Math.min(requests.length, replies.length) - 1];
      res.writeHead(reply.status, { 'Content-Type': 'application/json', ...reply.headers });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const outcome = await run(`http://127.0.0.1:${port}`);
    return { outcome, requests };
  } finally {
    // Node 18's close() waits out idle keep-alive sockets (~5s) — it only
    // started closing them itself in Node 19 — which collides with the test
    // timeout. closeAllConnections() exists since 18.2.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Split a captured multipart/form-data body into its parts, in wire order. */
function parseMultipart(request: CapturedRequest): MultipartPart[] {
  const contentType = request.headers['content-type'] ?? '';
  const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (boundary === null) {
    throw new Error(`not a multipart request: content-type "${contentType}"`);
  }
  // Each part sits between two delimiters as "\r\n<headers>\r\n\r\n<value>\r\n";
  // the first chunk is the (empty) preamble, the last is the closing "--\r\n".
  return request.raw
    .split(`--${boundary[1] ?? boundary[2]}`)
    .slice(1, -1)
    .map((chunk) => {
      const headerEnd = chunk.indexOf('\r\n\r\n');
      const head = chunk.slice(2, headerEnd);
      const disposition =
        /content-disposition:\s*form-data;\s*name="([^"]*)"(?:;\s*filename="([^"]*)")?/i.exec(head);
      if (disposition === null) {
        throw new Error(`part without a form-data disposition:\n${head}`);
      }
      return {
        name: disposition[1],
        filename: disposition[2],
        type: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1],
        value: chunk.slice(headerEnd + 4, -2),
      };
    });
}

/** The text value of every part with this name, in wire order. */
const valuesOf = (parts: MultipartPart[], name: string) =>
  parts.filter((part) => part.name === name).map((part) => part.value);

describe('GeminaClient.processDocument — real wire capture', () => {
  // No mocked DocumentApi here: the request travels through the generated
  // client, real FormData and real fetch into a local node:http server, and
  // the assertions read the raw body — the level at which both the
  // "filename=blob, octet-stream" bug and the joined extraction_types bug
  // were originally observed.
  async function captureRequest(
    source: DocumentSource,
    extractionTypes: UploadExtractionTypeEnum[],
    options: ProcessDocumentOptions = {},
    clientOptions: (baseUrl: string) => GeminaClientOptions = () => ({}),
  ): Promise<CapturedRequest> {
    // Terminal success -> processDocument returns without polling.
    const success = { status: 'success', data: null, meta: { correlationId: 'corr-wire' } };
    const { requests } = await withScriptedServer(
      [{ status: 200, body: JSON.stringify(success) }],
      (baseUrl) =>
        new GeminaClient('test-api-key', baseUrl, clientOptions(baseUrl)).processDocument(
          source,
          extractionTypes,
          options,
        ),
    );
    if (requests.length === 0) {
      throw new Error('no request reached the capture server');
    }
    return requests[requests.length - 1];
  }

  async function captureParts(
    source: Blob,
    extractionTypes: UploadExtractionTypeEnum[] = EXTRACTION_TYPES,
    options: ProcessDocumentOptions = {},
  ): Promise<MultipartPart[]> {
    return parseMultipart(await captureRequest(source, extractionTypes, options));
  }

  async function captureFilePartOnWire(source: Blob): Promise<MultipartPart> {
    const fileParts = (await captureParts(source)).filter((part) => part.name === 'file');
    expect(fileParts).toHaveLength(1);
    return fileParts[0];
  }

  it('regression: two extraction types go out as two bare extraction_types parts, one value each, in order', async () => {
    const parts = await captureParts(BLOB_SOURCE, ['invoice_headers', 'invoice_line_items']);
    expect(valuesOf(parts, 'extraction_types')).toEqual(['invoice_headers', 'invoice_line_items']);
    // Bare name: no "extraction_types[]" or "extraction_types[0]" variants.
    expect(parts.filter((part) => part.name.startsWith('extraction_types'))).toHaveLength(2);
  });

  it('guard: one extraction type goes out as exactly one extraction_types part', async () => {
    const parts = await captureParts(BLOB_SOURCE, ['invoice_headers']);
    expect(valuesOf(parts, 'extraction_types')).toEqual(['invoice_headers']);
  });

  it('guard: scalar options are plain text and booleans are true/false, including an explicit false', async () => {
    const parts = await captureParts(BLOB_SOURCE, ['custom_template', 'invoice_headers'], {
      externalId: 'ext-wire-1',
      templateId: '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
      modelType: 'velox',
      thinking: true,
      evaluation: false,
      endUserId: 'end-user-7',
    });
    expect(valuesOf(parts, 'external_id')).toEqual(['ext-wire-1']);
    expect(valuesOf(parts, 'template_id')).toEqual(['3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f']);
    expect(valuesOf(parts, 'model_type')).toEqual(['velox']);
    expect(valuesOf(parts, 'thinking')).toEqual(['true']);
    expect(valuesOf(parts, 'evaluation')).toEqual(['false']);
    expect(valuesOf(parts, 'end_user_id')).toEqual(['end-user-7']);
    for (const part of parts.filter((p) => p.name !== 'file')) {
      expect(part.filename, `${part.name} must be a text part`).toBeUndefined();
      expect(part.type, `${part.name} must be a text part`).toBeUndefined();
    }
  });

  it('guard: options left out are not sent at all', async () => {
    const parts = await captureParts(BLOB_SOURCE, ['invoice_headers']);
    // external_id is always sent: the helper generates one when it's omitted.
    expect(parts.map((part) => part.name).sort()).toEqual(
      ['external_id', 'extraction_types', 'file'].sort(),
    );
  });

  it('guard: the X-API-Key header and a configured middleware header reach the wire', async () => {
    const request = await captureRequest(BLOB_SOURCE, ['invoice_headers', 'invoice_line_items'], {}, () => ({
      middleware: [
        {
          pre: async (context) => ({
            ...context,
            init: {
              ...context.init,
              headers: { ...(context.init.headers as Record<string, string>), 'X-Trace-Id': 'trace-7' },
            },
          }),
        },
      ],
    }));
    expect(request.headers['x-api-key']).toBe('test-api-key');
    expect(request.headers['x-trace-id']).toBe('trace-7');
  });

  it('regression: an injected DocumentApi also sends one extraction_types part per type, with its own auth', async () => {
    const request = await captureRequest(BLOB_SOURCE, ['invoice_headers', 'invoice_line_items'], {}, (baseUrl) => ({
      apis: { documents: new DocumentApi(new Configuration({ basePath: baseUrl, apiKey: 'injected-key' })) },
    }));
    expect(request.headers['x-api-key']).toBe('injected-key');
    expect(valuesOf(parseMultipart(request), 'extraction_types')).toEqual([
      'invoice_headers',
      'invoice_line_items',
    ]);
  });

  it('guard: a single malformed value is sent as one part, not split into paid extractions', async () => {
    const malformed = 'ocr,invoice_headers' as UploadExtractionTypeEnum;
    const request = await captureRequest(BLOB_SOURCE, [malformed], {});
    expect(valuesOf(parseMultipart(request), 'extraction_types')).toEqual(['ocr,invoice_headers']);
  });

  async function captureUrlBody(options: ProcessDocumentOptions): Promise<Record<string, unknown>> {
    const request = await captureRequest(
      { url: 'https://files.example.test/invoice.png' },
      ['invoice_headers', 'invoice_line_items'],
      options,
    );
    expect(request.headers['content-type']).toMatch(/^application\/json/);
    const body = JSON.parse(request.raw) as Record<string, unknown>;
    expect(body).not.toHaveProperty('external_id');
    expect(body.extractionTypes).toEqual(['invoice_headers', 'invoice_line_items']);
    expect(body.url).toBe('https://files.example.test/invoice.png');
    return body;
  }

  it('guard: a URL submit sends the caller-supplied id exactly, as externalId', async () => {
    const body = await captureUrlBody({ externalId: 'caller-ext-42' });
    expect(body.externalId).toBe('caller-ext-42');
  });

  it('guard: a URL submit without an id sends a generated one, as externalId', async () => {
    const body = await captureUrlBody({});
    expect(typeof body.externalId).toBe('string');
    expect(body.externalId).not.toBe('');
  });

  it('guard: bare HEIC Blob reaches the wire as document.heic / image/heic', async () => {
    const part = await captureFilePartOnWire(new Blob([ftypBytes('heic')]));
    if (typeof File !== 'undefined') {
      expect(part.filename).toBe('document.heic');
      expect(part.type).toBe('image/heic');
    } else {
      // Node 18 semantics: no global File to wrap with — the Blob must still
      // submit, unwrapped, exactly as before normalization existed.
      expect(part.filename).toBe('blob');
      expect(part.type).toBe('application/octet-stream');
    }
  });

  it('guard: a named, typed File keeps its own name and type on the wire', async () => {
    if (typeof File === 'undefined') {
      return; // File cannot even be constructed on this runtime (Node 18)
    }
    const part = await captureFilePartOnWire(
      new File([PNG_BYTES], 'invoice.png', { type: 'image/png' }),
    );
    expect(part.filename).toBe('invoice.png');
    expect(part.type).toBe('image/png');
  });

  it('guard: a named, typed File keeps its name, type and bytes in a two-type submit', async () => {
    if (typeof File === 'undefined') {
      return; // File cannot even be constructed on this runtime (Node 18)
    }
    const parts = await captureParts(
      new File([PNG_BYTES], 'invoice.png', { type: 'image/png' }),
      ['invoice_headers', 'invoice_line_items'],
    );
    const fileParts = parts.filter((part) => part.name === 'file');
    expect(fileParts).toHaveLength(1);
    expect(fileParts[0].filename).toBe('invoice.png');
    expect(fileParts[0].type).toBe('image/png');
    expect(fileParts[0].value).toBe(Buffer.from(PNG_BYTES).toString('latin1'));
  });

  it('guard: an unrecognized bare Blob still reaches the wire (unchanged behavior)', async () => {
    const part = await captureFilePartOnWire(new Blob(['not any known format']));
    expect(part.filename).toBe('blob');
    expect(part.type).toBe('application/octet-stream');
  });
});

describe('GeminaClient.processDocument — extraction_types request override', () => {
  // A FormData from another JS realm (an iframe, a vm context) has the same
  // interface but a different constructor, so `instanceof FormData` is false
  // for it. Node's vm contexts expose no FormData, so a minimal FormData-like
  // class is defined inside one.
  const ForeignFormData = runInNewContext(`(class FormData {
    constructor() { this.fields = []; }
    append(name, value) { this.fields.push([name, String(value)]); }
    delete(name) { this.fields = this.fields.filter(([n]) => n !== name); }
    getAll(name) { return this.fields.filter(([n]) => n === name).map(([, v]) => v); }
  })`) as new () => {
    append(name: string, value: string): void;
    getAll(name: string): string[];
  };

  /**
   * An injected DocumentApi that builds `body` the way the generated upload
   * does (one comma-joined extraction_types field), runs the helper's request
   * override on it if one is passed (the generated operation makes it
   * optional), and returns the body that would be sent.
   */
  async function bodyAfterOverride(
    body: unknown,
    extractionTypes: UploadExtractionTypeEnum[],
  ): Promise<unknown> {
    let overridden: unknown;
    const documents = {
      async createDocumentProcessingRequest(
        params: { extractionTypes: string[] },
        initOverrides?: InitOverrideFunction,
      ) {
        (body as { append?: (name: string, value: string) => void }).append?.(
          'extraction_types',
          params.extractionTypes.join(','),
        );
        if (initOverrides === undefined) {
          overridden = body;
        } else {
          const init = await initOverrides({
            init: { method: 'POST', headers: {}, body },
            context: { path: '/api/v1/documents/requests', method: 'POST', headers: {}, body },
          });
          overridden = init.body;
        }
        return makeResult(ResponseStatus.Success);
      },
    } as unknown as DocumentApi;
    await makeClient(documents).processDocument(BLOB_SOURCE, extractionTypes);
    return overridden;
  }

  it('regression: a FormData from another realm gets one extraction_types part per type', async () => {
    const body = new ForeignFormData();
    expect(body).not.toBeInstanceOf(FormData);
    const result = await bodyAfterOverride(body, ['invoice_headers', 'invoice_line_items']);
    expect(result).toBe(body);
    expect(body.getAll('extraction_types')).toEqual(['invoice_headers', 'invoice_line_items']);
  });

  it('guard: a FormData from another realm still uploads a single type', async () => {
    const body = new ForeignFormData();
    await bodyAfterOverride(body, ['invoice_headers']);
    expect(body.getAll('extraction_types')).toEqual(['invoice_headers']);
  });

  it('regression: a body that is not FormData-like throws GeminaError', async () => {
    const promise = bodyAfterOverride({ extraction_types: 'invoice_headers' }, ['invoice_headers']);
    await expect(promise).rejects.toBeInstanceOf(GeminaError);
    await expect(promise).rejects.toThrow(/FormData/);
  });
});

describe('GeminaClient.processDocument — failed result delivered as HTTP 500', () => {
  const FAILED_BODY = {
    status: 'failed',
    data: null,
    meta: { correlationId: CORRELATION_ID },
    errors: [{ error_code: 'PROCESSING_ERROR', description: 'boom' }],
  };

  function makeHttpError(body: unknown, status = 500): ResponseError {
    return new ResponseError(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
      'Response returned an error code',
    );
  }

  it('poll throwing ResponseError with a failed-result body becomes GeminaProcessingError immediately (no retry)', async () => {
    let polls = 0;
    const fake = {
      async createDocumentProcessingRequest() {
        return makeResult(ResponseStatus.Pending);
      },
      async getDocumentProcessingResultByCorrelationId() {
        polls++;
        throw makeHttpError(FAILED_BODY);
      },
    } as unknown as DocumentApi;
    const { sleepFn } = makeFakeSleep();

    const promise = makeClient(fake).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, {
      sleepFn,
      random: () => 0.5,
    });

    await expect(promise).rejects.toBeInstanceOf(GeminaProcessingError);
    const error = (await promise.catch((e: unknown) => e)) as GeminaProcessingError;
    expect(error.result.status).toBe(ResponseStatus.Failed);
    expect(error.result.meta.correlationId).toBe(CORRELATION_ID);
    expect(error.result.errors).toEqual(FAILED_BODY.errors);
    expect(polls).toBe(1); // terminal failed — the transient-retry rule must not apply
  });

  it('submit throwing ResponseError with a failed-result body becomes GeminaProcessingError', async () => {
    const fake = {
      async createDocumentProcessingRequest() {
        throw makeHttpError(FAILED_BODY);
      },
    } as unknown as DocumentApi;

    const promise = makeClient(fake).processDocument(BLOB_SOURCE, EXTRACTION_TYPES);
    await expect(promise).rejects.toBeInstanceOf(GeminaProcessingError);
    const error = (await promise.catch((e: unknown) => e)) as GeminaProcessingError;
    expect(error.result.status).toBe(ResponseStatus.Failed);
  });

  it('persistent ResponseError with a non-result JSON body is retried, then rethrown unchanged', async () => {
    let polls = 0;
    const httpError = makeHttpError({ detail: 'Internal Server Error' });
    const fake = {
      async createDocumentProcessingRequest() {
        return makeResult(ResponseStatus.Pending);
      },
      async getDocumentProcessingResultByCorrelationId() {
        polls++;
        throw httpError;
      },
    } as unknown as DocumentApi;
    const { sleepFn } = makeFakeSleep();

    const promise = makeClient(fake).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, {
      sleepFn,
      random: () => 0.5,
    });

    const error = await promise.catch((e: unknown) => e);
    expect(error).toBe(httpError);
    expect(error).not.toBeInstanceOf(GeminaProcessingError);
    expect(polls).toBe(3); // transient rule: 3 consecutive failures, then rethrow
  });

  it('ResponseError with a non-JSON body is rethrown unchanged', async () => {
    const httpError = new ResponseError(
      new Response('<html>502 Bad Gateway</html>', { status: 502 }),
      'Response returned an error code',
    );
    const fake = {
      async createDocumentProcessingRequest() {
        throw httpError;
      },
    } as unknown as DocumentApi;

    const error = await makeClient(fake)
      .processDocument(BLOB_SOURCE, EXTRACTION_TYPES)
      .catch((e: unknown) => e);
    expect(error).toBe(httpError);
  });

  it('non-ResponseError transport errors at submit pass through unwrapped (no retry)', async () => {
    let submits = 0;
    const transportError = new TypeError('fetch failed');
    const fake = {
      async createDocumentProcessingRequest() {
        submits++;
        throw transportError;
      },
    } as unknown as DocumentApi;

    const error = await makeClient(fake)
      .processDocument(BLOB_SOURCE, EXTRACTION_TYPES)
      .catch((e: unknown) => e);
    expect(error).toBe(transportError);
    expect(submits).toBe(1); // submit errors are never retried
  });
});

describe('GeminaClient.processDocument — transient poll failures are retried', () => {
  function make503(): ResponseError {
    return new ResponseError(
      new Response('upstream connect error', { status: 503 }),
      'Response returned an error code',
    );
  }

  /** Fake whose poll behavior is scripted per attempt: an Error instance throws, a result returns. */
  function makeScriptedPoll(script: Array<Error | DocumentProcessingResultOutDTO>): {
    documents: DocumentApi;
    polls: () => number;
  } {
    let attempt = 0;
    const fake = {
      async createDocumentProcessingRequest() {
        return makeResult(ResponseStatus.Pending);
      },
      async getDocumentProcessingResultByCorrelationId() {
        const step = script[Math.min(attempt, script.length - 1)];
        attempt++;
        if (step instanceof Error) {
          throw step;
        }
        return step;
      },
    };
    return { documents: fake as unknown as DocumentApi, polls: () => attempt };
  }

  it('two transient 503s then success: returns the result on the same backoff schedule', async () => {
    const success = makeResult(ResponseStatus.Success);
    const { documents, polls } = makeScriptedPoll([make503(), make503(), success]);
    const { sleepFn, waits } = makeFakeSleep();

    const result = await makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, {
      sleepFn,
      random: () => 0.5, // jitter factor 1.0
    });

    expect(result).toBe(success);
    expect(polls()).toBe(3);
    // Failed attempts keep the schedule growing: 2.0, 3.0, 4.5.
    expect(waits).toHaveLength(3);
    expect(waits[0]).toBeCloseTo(2.0, 9);
    expect(waits[1]).toBeCloseTo(3.0, 9);
    expect(waits[2]).toBeCloseTo(4.5, 9);
  });

  it('three consecutive transient errors: the third propagates as the same instance', async () => {
    const e1 = new TypeError('fetch failed (1)');
    const e2 = make503();
    const e3 = new TypeError('fetch failed (3)');
    const { documents, polls } = makeScriptedPoll([e1, e2, e3]);
    const { sleepFn } = makeFakeSleep();

    const error = await makeClient(documents)
      .processDocument(BLOB_SOURCE, EXTRACTION_TYPES, { sleepFn, random: () => 0.5 })
      .catch((e: unknown) => e);

    expect(error).toBe(e3);
    expect(polls()).toBe(3);
  });

  it('a successful poll resets the consecutive-failure counter', async () => {
    const success = makeResult(ResponseStatus.Success);
    const { documents, polls } = makeScriptedPoll([
      make503(),
      make503(),
      makeResult(ResponseStatus.InProcess), // success (non-terminal) — resets the counter
      make503(),
      make503(),
      success,
    ]);
    const { sleepFn } = makeFakeSleep();

    const result = await makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, {
      sleepFn,
      random: () => 0.5,
    });

    expect(result).toBe(success);
    expect(polls()).toBe(6); // 2 failures + reset + 2 failures never reach the 3-in-a-row limit
  });

  it('transient failures still respect the overall deadline (GeminaTimeoutError wins)', async () => {
    const { documents } = makeScriptedPoll([
      make503(),
      makeResult(ResponseStatus.InProcess),
      make503(),
      makeResult(ResponseStatus.InProcess),
    ]);
    const { sleepFn } = makeFakeSleep();

    // waits (jitter 1.0): 2 + 3 fit in 7s; the third is capped at the 2s left -> timeout.
    const error = await makeClient(documents)
      .processDocument(BLOB_SOURCE, EXTRACTION_TYPES, {
        timeoutSeconds: 7,
        sleepFn,
        random: () => 0.5,
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminaTimeoutError);
    expect((error as GeminaTimeoutError).correlationId).toBe(CORRELATION_ID);
  });
});

describe('GeminaClient construction', () => {
  it('builds an API-key configuration with the given base URL (trailing slash stripped)', () => {
    const client = new GeminaClient('my-key', 'https://api.staging.gemina.co/');
    expect(client.configuration.basePath).toBe('https://api.staging.gemina.co');
    expect(client.configuration.apiKey).toBeDefined();
    expect(client.configuration.accessToken).toBeUndefined();
  });

  it('passes user-provided default headers through to the configuration', () => {
    const client = new GeminaClient('my-key', 'https://api.gemina.co', {
      headers: { 'X-Custom': 'yes' },
    });
    expect(client.configuration.headers).toEqual({ 'X-Custom': 'yes' });
  });

  it('defaults to the production base URL', () => {
    const client = new GeminaClient('my-key');
    expect(client.configuration.basePath).toBe('https://api.gemina.co');
  });

  it('withSessionToken builds a bearer-token configuration', async () => {
    const client = GeminaClient.withSessionToken('session-token', 'https://api.staging.gemina.co');
    expect(client.configuration.basePath).toBe('https://api.staging.gemina.co');
    expect(client.configuration.apiKey).toBeUndefined();
    // The generated client sends the accessToken value verbatim as the
    // Authorization header, so it must carry the "Bearer " scheme prefix.
    expect(await client.configuration.accessToken?.('OAuth2PasswordBearer', [])).toBe(
      'Bearer session-token',
    );
  });

  it('withSessionToken does not double an existing Bearer prefix', async () => {
    const client = GeminaClient.withSessionToken('Bearer already-prefixed');
    expect(await client.configuration.accessToken?.('OAuth2PasswordBearer', [])).toBe(
      'Bearer already-prefixed',
    );
  });

  it('exposes lazily-constructed generated API groups', () => {
    const client = new GeminaClient('my-key');
    expect(client.documents).toBe(client.documents);
    expect(client.retrieval).toBe(client.retrieval);
    expect(client.chat).toBeDefined();
    expect(client.templates).toBeDefined();
    expect(client.files).toBeDefined();
    expect(client.fileTag).toBeDefined();
    expect(client.sessions).toBeDefined();
    expect(client.subscriptions).toBeDefined();
    expect(client.billing).toBeDefined();
    expect(client.webhooks).toBeInstanceOf(WebhooksApi);
    expect(client.webhooks).toBe(client.webhooks);
  });

  it('an endpoint create with a filter sends scope, apiKeyIds and includeConnectedApps by those names', async () => {
    const keyId = '0d3c1e52-58f1-4c0c-a7de-0d0a3a1b2c3d';
    const sent: { url: string; method?: string; body: unknown }[] = [];
    const fetchApi = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      sent.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) });
      const created = {
        id: '5f2b7c1e-2b6b-4f0e-9a1c-3d4e5f6a7b8c', url: 'https://example.com/gemina/webhook', enabled: true,
        notBefore: '2026-12-04T10:00:00Z', secret: 'whsec_test', scope: 'selected', apiKeyIds: [keyId],
        includeConnectedApps: true, disabledReason: null,
      };
      return new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } });
    };
    const client = GeminaClient.withSessionToken('account-login-jwt', 'https://api.example.test', { fetchApi });

    const created = await client.webhooks.createWebhookEndpoint({
      webhookEndpointCreateInDTO: {
        url: 'https://example.com/gemina/webhook',
        scope: 'selected',
        apiKeyIds: [keyId],
        includeConnectedApps: true,
      },
    });

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('POST');
    expect(sent[0].url).toBe('https://api.example.test/api/v1/webhooks/endpoints');
    expect(sent[0].body).toEqual({
      url: 'https://example.com/gemina/webhook',
      scope: 'selected',
      apiKeyIds: [keyId],
      includeConnectedApps: true,
    });
    expect([created.scope, created.apiKeyIds, created.includeConnectedApps, created.secret]).toEqual([
      'selected', [keyId], true, 'whsec_test',
    ]);
  });
});

// The body staging answered GET /api/v1/enterprise/me/usage with on 2026-12-15,
// as sent but for the contract id: the times carry microseconds and no offset.
const USAGE_SUMMARY_BODY =
  '{"createdAt":null,"createdAtTimestamp":null,"contractId":"0f6d2a41-3b7e-4c58-9a10-5d2e8c7b4f13",' +
  '"periodStart":"2026-12-01T00:00:00","periodEnd":"2027-01-01T00:00:00","totalUsageCents":10,' +
  '"lineItems":[{"createdAt":null,"createdAtTimestamp":null,"operationType":"header","modelType":"velox",' +
  '"featureType":"basic","units":6,"totalCostCents":9,"totalBeforeDiscountCents":9,"totalDiscountCents":0},' +
  '{"createdAt":null,"createdAtTimestamp":null,"operationType":"index","modelType":"invictus",' +
  '"featureType":"basic","units":1,"totalCostCents":1,"totalBeforeDiscountCents":1,"totalDiscountCents":0}],' +
  '"dataRefreshedAt":"2026-12-15T21:19:52.214325"}';

describe('spec 1.18.0 on the wire', () => {
  interface SentRequest {
    url: URL;
    method?: string;
    authorization: string | null;
  }

  /** A session-token client (the account-login JWT) whose fetch records each
   *  request and answers 200 with the next JSON body. */
  function sessionClientAnswering(bodies: string[], sent: SentRequest[]): GeminaClient {
    const queue = [...bodies];
    const fetchApi = async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      sent.push({
        url: new URL(String(url)),
        method: init?.method,
        authorization: new Headers(init?.headers).get('Authorization'),
      });
      return new Response(queue.shift(), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    return GeminaClient.withSessionToken('account-login-jwt', 'https://api.example.test', { fetchApi });
  }

  it('the usage summary reads the refresh time, and null or a missing key as undefined', async () => {
    const withNull = JSON.stringify({ ...JSON.parse(USAGE_SUMMARY_BODY), dataRefreshedAt: null });
    const { dataRefreshedAt: _dropped, ...older } = JSON.parse(USAGE_SUMMARY_BODY); // an API older than 1.18.0
    const withoutKey = JSON.stringify(older);
    expect([withNull.includes('"dataRefreshedAt":null'), withoutKey.includes('dataRefreshedAt')]).toEqual([true, false]);
    const sent: SentRequest[] = [];
    const client = sessionClientAnswering([USAGE_SUMMARY_BODY, withNull, withoutKey], sent);
    // The facade has no enterprise accessor: the generated group, built on the
    // client's configuration as the facade builds its own groups.
    const enterprise = new EnterpriseApi(client.configuration);

    const usage = await enterprise.getMyUsage();

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url.href).toBe('https://api.example.test/api/v1/enterprise/me/usage');
    expect(sent[0].authorization).toBe('Bearer account-login-jwt');
    const refreshedAt = usage.dataRefreshedAt as Date;
    expect(refreshedAt).toBeInstanceOf(Date);
    // The generated model does `new Date(wire)`, and the wire value has no
    // offset: JavaScript reads that as LOCAL time, not as the UTC time the API
    // means, so the instant is off by the machine's UTC offset wherever that
    // is not zero. A Date also holds milliseconds only: .214325 becomes .214.
    expect(refreshedAt.getTime()).toBe(new Date(2026, 11, 15, 21, 19, 52, 214).getTime());
    expect(refreshedAt.getTime() - Date.UTC(2026, 11, 15, 21, 19, 52, 214)).toBe(
      refreshedAt.getTimezoneOffset() * 60_000,
    );
    expect(usage.totalUsageCents).toBe(10);
    expect(usage.lineItems?.map((item) => [item.operationType, item.units])).toEqual([['header', 6], ['index', 1]]);

    const usageWithNull = await enterprise.getMyUsage();
    const usageWithoutKey = await enterprise.getMyUsage();

    expect(sent).toHaveLength(3);
    // The generated reader turns a null and a missing key alike into undefined.
    expect(usageWithNull.dataRefreshedAt).toBeUndefined();
    expect(usageWithoutKey.dataRefreshedAt).toBeUndefined();
    expect([usageWithNull.totalUsageCents, usageWithoutKey.totalUsageCents]).toEqual([10, 10]);
    expect([usageWithNull.lineItems?.length, usageWithoutKey.lineItems?.length]).toEqual([2, 2]);
  });

  it('an enterprise transaction reads the exact amount as a string', async () => {
    const listed = {
      createdAt: null, createdAtTimestamp: null,
      servedAt: '2026-12-15T21:24:10.401122', servedAtTimestamp: 1797369850.401122,
      count: 2,
      transactions: [
        {
          id: '9b1f4c1e-6a0d-4d53-8a55-2f7a1c0e4b11', amountCents: 2, amountCentsDecimal: '1.35',
          createdAt: '2026-12-15T21:10:03.512345', createdAtTimestamp: 1797369003.512345,
          description: 'header / velox / basic', discountCents: 0, discountPercent: null,
          referenceId: '3c8e2f7a-51d4-4b0a-9e6f-7d2b8a4c1e90',
          referenceExternalId: 'po-1042', referenceFilename: 'invoice-1042.pdf',
        },
        {
          id: 'c4d7a2b8-0f3e-4a61-b9d2-5e8f1a7c3d06', amountCents: 5, amountCentsDecimal: null,
          createdAt: '2026-12-14T09:02:41.118203', createdAtTimestamp: 1797238961.118203,
          description: 'line_item / invictus / thinking', discountCents: null, discountPercent: null,
          referenceId: null, referenceExternalId: null, referenceFilename: null,
        },
      ],
    };
    const sent: SentRequest[] = [];
    const client = sessionClientAnswering([JSON.stringify(listed)], sent);

    const page = await new EnterpriseApi(client.configuration).getMyTransactions();

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url.href).toBe('https://api.example.test/api/v1/enterprise/me/transactions');
    expect(page.count).toBe(2);
    const [exact, older] = page.transactions;
    // The exact charge stays the string the API sent, never a number.
    expect(typeof exact.amountCentsDecimal).toBe('string');
    expect(exact.amountCentsDecimal).toBe('1.35');
    expect(exact.amountCents).toBe(2);
    // The generated reader turns the null into undefined.
    expect(older.amountCentsDecimal).toBeUndefined();
    expect(older.amountCents).toBe(5);
  });

  it('the extractions list puts the time zone on the wire under its own name', async () => {
    const empty = {
      status: 'success',
      meta: { count: 0, skip: 0, limit: 100, sortMethod: 'desc', filters: {} },
      data: { extractions: [] },
    };
    const sent: SentRequest[] = [];
    const client = sessionClientAnswering([JSON.stringify(empty)], sent);

    const listed = await client.documents.findDocumentExtractionsByUser({
      // Date-only strings are UTC midnight; the generated client sends the UTC day.
      fromDate: new Date('2026-12-01'),
      toDate: new Date('2026-12-15'),
      timezone: 'Asia/Jerusalem',
      sortField: 'created_at',
    });

    expect(sent).toHaveLength(1);
    expect(sent[0].method).toBe('GET');
    expect(sent[0].url.origin + sent[0].url.pathname).toBe('https://api.example.test/api/v1/documents/extractions/user');
    // Each value under its own name, and nothing else is sent.
    expect([...sent[0].url.searchParams.entries()].sort()).toEqual([
      ['from_date', '2026-12-01'],
      ['sort_field', 'created_at'],
      ['timezone', 'Asia/Jerusalem'],
      ['to_date', '2026-12-15'],
    ]);
    expect(listed.data?.extractions).toEqual([]);
    expect(listed.meta.count).toBe(0);
  });
});

// -- addExtractionsAndWait (add-on twin of processDocument) -------------------

const POLL_CORRELATION_ID = 'poll-corr-999'; // distinct from CORRELATION_ID
const DOCUMENT_ID = 'doc-abc';

interface AddOnFakeCalls {
  addOn: Array<{ documentId: string; addExtractionsInDTO: Record<string, unknown> }>;
  polls: Array<{ correlationId: string }>;
}

function makeFakeAddOnDocuments(
  pollResults: DocumentProcessingResultOutDTO[],
  pollCorrelationId: string = POLL_CORRELATION_ID,
): { documents: DocumentApi; calls: AddOnFakeCalls } {
  const calls: AddOnFakeCalls = { addOn: [], polls: [] };
  const fake = {
    async addDocumentExtractions(params: {
      documentId: string;
      addExtractionsInDTO: Record<string, unknown>;
    }) {
      calls.addOn.push(params);
      return {
        status: ResponseStatus.InProcess,
        data: null,
        pollCorrelationId,
        newExtractionIds: ['ext-new-1'],
        meta: { documentId: params.documentId, createdAt: '2026-09-06T00:00:00Z', contentPurgedAt: null, correlationId: pollCorrelationId },
      };
    },
    async getDocumentProcessingResultByCorrelationId(params: { correlationId: string }) {
      calls.polls.push(params);
      const index = Math.min(calls.polls.length - 1, pollResults.length - 1);
      const result = pollResults[index];
      if (result === undefined) {
        throw new Error('fake DocumentApi: no poll results configured');
      }
      return result;
    },
  };
  return { documents: fake as unknown as DocumentApi, calls };
}

describe('GeminaClient.addExtractionsAndWait', () => {
  it('polls the add-on pollCorrelationId (not the upload one) to terminal', async () => {
    const success = makeResult(ResponseStatus.Success, POLL_CORRELATION_ID);
    const { documents, calls } = makeFakeAddOnDocuments([
      makeResult(ResponseStatus.InProcess, POLL_CORRELATION_ID),
      success,
    ]);
    const { sleepFn } = makeFakeSleep();

    const result = await makeClient(documents).addExtractionsAndWait(
      DOCUMENT_ID,
      EXTRACTION_TYPES,
      { sleepFn, random: () => 0.5 },
    );

    expect(result).toBe(success);
    expect(calls.addOn).toHaveLength(1);
    expect(calls.addOn[0]?.documentId).toBe(DOCUMENT_ID);
    expect(calls.addOn[0]?.addExtractionsInDTO.extractionTypes).toEqual(EXTRACTION_TYPES);
    // Polled the add-on's pollCorrelationId, twice.
    expect(calls.polls).toEqual([
      { correlationId: POLL_CORRELATION_ID },
      { correlationId: POLL_CORRELATION_ID },
    ]);
  });

  it('forwards all per-extraction options', async () => {
    const { documents, calls } = makeFakeAddOnDocuments([
      makeResult(ResponseStatus.Success, POLL_CORRELATION_ID),
    ]);
    const { sleepFn } = makeFakeSleep();

    await makeClient(documents).addExtractionsAndWait(DOCUMENT_ID, ['custom_template'], {
      templateId: 'tmpl-1',
      modelType: 'praetorian',
      thinking: true,
      evaluation: false,
      correction: true,
      includeCoordinates: true,
      sleepFn,
      random: () => 0.5,
    });

    const dto = calls.addOn[0]?.addExtractionsInDTO;
    expect(dto?.templateId).toBe('tmpl-1');
    expect(dto?.modelType).toBe('praetorian');
    expect(dto?.thinking).toBe(true);
    expect(dto?.evaluation).toBe(false);
    expect(dto?.correction).toBe(true);
    expect(dto?.includeCoordinates).toBe(true);
  });

  it('rejects an empty extractionTypes array', async () => {
    const { documents } = makeFakeAddOnDocuments([]);
    await expect(
      makeClient(documents).addExtractionsAndWait(DOCUMENT_ID, []),
    ).rejects.toBeInstanceOf(GeminaError);
  });

  it('raises GeminaProcessingError on a terminal failed poll', async () => {
    const failed = makeResult(ResponseStatus.Failed, POLL_CORRELATION_ID);
    const { documents } = makeFakeAddOnDocuments([failed]);
    const { sleepFn } = makeFakeSleep();
    await expect(
      makeClient(documents).addExtractionsAndWait(DOCUMENT_ID, EXTRACTION_TYPES, {
        sleepFn,
        random: () => 0.5,
      }),
    ).rejects.toBeInstanceOf(GeminaProcessingError);
  });

  it('times out carrying the add-on pollCorrelationId', async () => {
    const { documents } = makeFakeAddOnDocuments([
      makeResult(ResponseStatus.InProcess, POLL_CORRELATION_ID),
    ]);
    const { sleepFn } = makeFakeSleep();
    await expect(
      makeClient(documents)
        .addExtractionsAndWait(DOCUMENT_ID, EXTRACTION_TYPES, {
          timeoutSeconds: 4.0,
          sleepFn,
          random: () => 0.5,
        })
        .catch((e) => {
          expect(e).toBeInstanceOf(GeminaTimeoutError);
          expect((e as GeminaTimeoutError).correlationId).toBe(POLL_CORRELATION_ID);
          throw e;
        }),
    ).rejects.toBeInstanceOf(GeminaTimeoutError);
  });
});

// ---- Contract §4 #9: submitDocument (submit only) ----
//
// "new:" tests cover behaviour submitDocument adds. "guard:" tests pin what
// processDocument's submit already did (a native error passes through, the
// accepted result survives an early timeout); the submitDocument guards can
// only run once the method exists.

const ACCEPTED_CORRELATION_ID = '0b7c2a4e-58f1-4d0c-9a6e-2f4d8c1b3e57';
const ATTEMPT_ID = '6f1e9d2c-3b4a-4e5f-8a7b-9c0d1e2f3a4b';
const SUBMIT_TEMPLATE_ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';

/** The API's accepted submit body (`build_document_processing_accepted_response`). */
const ACCEPTED_BODY = JSON.stringify({
  status: 'in_process',
  data: null,
  errors: [],
  meta: { correlationId: ACCEPTED_CORRELATION_ID, externalId: ATTEMPT_ID },
});

/** A failed envelope (`build_error_response`): `errors` holds the exception's fields. */
function failedEnvelope(
  errorCode: string,
  description: string,
  meta: unknown = { correlationId: ACCEPTED_CORRELATION_ID },
): string {
  return JSON.stringify({
    status: 'failed',
    data: null,
    meta,
    errors: [{ error_code: errorCode, description }],
  });
}

/** Runs one submitDocument against scripted replies; returns its result or error and the request log. */
async function submitAgainst(
  replies: ScriptedReply[],
  source: DocumentSource = BLOB_SOURCE,
  extractionTypes: UploadExtractionTypeEnum[] = EXTRACTION_TYPES,
  options: Parameters<GeminaClient['submitDocument']>[2] = {},
): Promise<{ outcome: unknown; requests: CapturedRequest[] }> {
  return withScriptedServer(replies, (baseUrl) =>
    new GeminaClient('test-api-key', baseUrl)
      .submitDocument(source, extractionTypes, options)
      .catch((error: unknown) => error),
  );
}

/** The caught error, checked to be exactly `GeminaProcessingError`. */
function processingError(outcome: unknown): GeminaProcessingError {
  expect(outcome).toBeInstanceOf(GeminaProcessingError);
  return outcome as GeminaProcessingError;
}

/** The caught error, checked to be the malformed-response `GeminaError` and not the processing error. */
function malformedError(outcome: unknown): GeminaError {
  expect(outcome).toBeInstanceOf(GeminaError);
  expect(outcome).not.toBeInstanceOf(GeminaProcessingError);
  expect((outcome as GeminaError).message).toMatch(/^Malformed server response/);
  return outcome as GeminaError;
}

/** The caught error, checked to be the generated client's own `ResponseError`. */
function nativeError(outcome: unknown): ResponseError {
  expect(outcome).toBeInstanceOf(ResponseError);
  expect(outcome).not.toBeInstanceOf(GeminaError);
  return outcome as ResponseError;
}

/**
 * A response whose `clone()` buffers the way node-fetch's does. node-fetch
 * pipes the body into two `PassThrough` streams, and a pipe stops reading
 * its source while either destination is full, so reading the clone while
 * the original stays unread stalls once the original's 16 KiB buffer fills.
 * Undici's `clone()` is a `tee()` that buffers without limit, so a plain
 * `Response` can't show this. Here both bodies share one source, which
 * advances only while every body has room.
 */
function nodeFetchLikeResponse(body: string, init: ResponseInit): Response {
  const bytes = new TextEncoder().encode(body);
  const highWaterMark = 16 * 1024;
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  let offset = 0;
  const pump = (): void => {
    while (offset < bytes.length && bodies.every((each) => (each.desiredSize ?? 0) > 0)) {
      const chunk = bytes.slice(offset, offset + highWaterMark);
      offset += chunk.length;
      bodies.forEach((each) => each.enqueue(chunk.slice()));
      if (offset === bytes.length) {
        bodies.forEach((each) => each.close());
      }
    }
  };
  const nextBody = (): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>(
      {
        start(controller) {
          // A body cloned after the source started gets what it already sent.
          if (offset > 0) {
            controller.enqueue(bytes.slice(0, offset));
          }
          if (offset === bytes.length) {
            controller.close();
          }
          bodies.push(controller);
        },
        pull: pump,
      },
      { highWaterMark, size: (chunk) => chunk.byteLength },
    );
  class NodeFetchLikeResponse extends Response {
    override clone(): Response {
      return new Response(nextBody(), { status: this.status, statusText: this.statusText, headers: this.headers });
    }
  }
  return new NodeFetchLikeResponse(nextBody(), init);
}

/** `promise`'s value, or `stalled` when it hasn't settled within `ms`. */
async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | 'stalled'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<'stalled'>((resolve) => {
    timer = setTimeout(() => resolve('stalled'), ms);
  });
  try {
    return await Promise.race([promise, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

describe('GeminaClient.submitDocument', () => {
  it('new: returns the accepted in_process body and sends exactly the submit POST', async () => {
    const { outcome, requests } = await submitAgainst([{ status: 202, body: ACCEPTED_BODY }]);

    const result = outcome as DocumentProcessingResultOutDTO;
    expect(result.status).toBe(ResponseStatus.InProcess);
    expect(result.meta.correlationId).toBe(ACCEPTED_CORRELATION_ID);
    expect(requests.map((r) => [r.method, r.url])).toEqual([['POST', '/api/v1/documents/requests']]);
  });

  it('new: the submit carries the exact external_id, ordered types, end user, template and all five settings', async () => {
    // Binary bytes, not text: a submit that re-read the file as text would
    // turn ff 00 fe into ef bf bd 00 ef bf bd.
    const binary = Uint8Array.of(0xff, 0x00, 0xfe);
    const { requests } = await submitAgainst(
      [{ status: 202, body: ACCEPTED_BODY }],
      new Blob([binary], { type: 'image/png' }),
      ['custom_template', 'invoice_headers'],
      {
        externalId: ATTEMPT_ID,
        endUserId: 'end-user-7',
        templateId: SUBMIT_TEMPLATE_ID,
        modelType: 'invictus',
        thinking: true,
        evaluation: false,
        correction: true,
        includeCoordinates: false,
      },
    );

    const parts = parseMultipart(requests[0]);
    expect(valuesOf(parts, 'external_id')).toEqual([ATTEMPT_ID]);
    expect(valuesOf(parts, 'extraction_types')).toEqual(['custom_template', 'invoice_headers']);
    expect(valuesOf(parts, 'end_user_id')).toEqual(['end-user-7']);
    expect(valuesOf(parts, 'template_id')).toEqual([SUBMIT_TEMPLATE_ID]);
    expect(valuesOf(parts, 'model_type')).toEqual(['invictus']);
    expect(valuesOf(parts, 'thinking')).toEqual(['true']);
    expect(valuesOf(parts, 'evaluation')).toEqual(['false']);
    expect(valuesOf(parts, 'correction')).toEqual(['true']);
    expect(valuesOf(parts, 'include_coordinates')).toEqual(['false']);
    const files = parts.filter((part) => part.name === 'file');
    expect(files.map((part) => [part.filename, part.type, part.value])).toEqual([
      ['blob', 'image/png', Buffer.from(binary).toString('latin1')],
    ]);
  });

  it('new: a URL source goes to /requests/web once and returns the accepted body', async () => {
    const { outcome, requests } = await submitAgainst(
      [{ status: 202, body: ACCEPTED_BODY }],
      { url: 'https://files.example.test/invoice.png' },
      EXTRACTION_TYPES,
      { externalId: ATTEMPT_ID },
    );

    expect((outcome as DocumentProcessingResultOutDTO).meta.correlationId).toBe(ACCEPTED_CORRELATION_ID);
    expect(requests.map((r) => [r.method, r.url])).toEqual([['POST', '/api/v1/documents/requests/web']]);
    expect(JSON.parse(requests[0].raw).externalId).toBe(ATTEMPT_ID);
  });

  it('new: an empty type list is rejected before any request', async () => {
    const { outcome, requests } = await submitAgainst([{ status: 202, body: ACCEPTED_BODY }], BLOB_SOURCE, []);

    expect(outcome).toBeInstanceOf(GeminaError);
    expect(requests).toHaveLength(0);
  });

  it('new: a non-terminal response without a correlation id is malformed', async () => {
    const body = JSON.stringify({ status: 'in_process', data: null, meta: {} });
    const error = malformedError((await submitAgainst([{ status: 202, body }])).outcome);
    expect(error.httpStatus).toBe(202);
    expect(error.responseBody).toBe(body);
  });

  it('new: a terminal success without a correlation id is returned', async () => {
    const body = JSON.stringify({ status: 'success', data: null, meta: {} });
    const result = (await submitAgainst([{ status: 200, body }])).outcome as DocumentProcessingResultOutDTO;
    expect(result.status).toBe(ResponseStatus.Success);
  });

  it('new: an unknown status with a correlation id is returned', async () => {
    const body = JSON.stringify({
      status: 'queued_for_review',
      data: null,
      meta: { correlationId: ACCEPTED_CORRELATION_ID },
    });
    const result = (await submitAgainst([{ status: 202, body }])).outcome as DocumentProcessingResultOutDTO;
    expect(result.status).toBe('queued_for_review');
    expect(result.meta.correlationId).toBe(ACCEPTED_CORRELATION_ID);
  });

  it('new: an unknown status without a correlation id is malformed', async () => {
    const body = JSON.stringify({ status: 'queued_for_review', data: null, meta: {} });
    malformedError((await submitAgainst([{ status: 202, body }])).outcome);
  });

  it('new: a 200 failed body raises the processing error with its status and body', async () => {
    const body = failedEnvelope('PROCESSING_ERROR', 'unreadable document');
    const error = processingError((await submitAgainst([{ status: 200, body }])).outcome);
    expect(error.httpStatus).toBe(200);
    expect(error.responseBody).toBe(body);
    expect(error.result.errors).toEqual([{ error_code: 'PROCESSING_ERROR', description: 'unreadable document' }]);
  });

  it('new: a 409 CONFLICT_ERROR and a 500 with the same correlation id are told apart by error_code', async () => {
    const conflictBody = failedEnvelope('CONFLICT_ERROR', 'This attempt was already submitted');
    const serverBody = failedEnvelope('INTERNAL_ERROR', 'Extraction engine unavailable');
    const conflict = processingError((await submitAgainst([{ status: 409, body: conflictBody }])).outcome);
    const server = processingError((await submitAgainst([{ status: 500, body: serverBody }])).outcome);

    expect(conflict.result.errors?.[0].error_code).toBe('CONFLICT_ERROR');
    expect(server.result.errors?.[0].error_code).toBe('INTERNAL_ERROR');
    expect(conflict.result.errors?.[0].description).toBe('This attempt was already submitted');
    expect(server.result.errors?.[0].description).toBe('Extraction engine unavailable');
    expect(conflict.result.meta.correlationId).toBe(ACCEPTED_CORRELATION_ID);
    expect(server.result.meta.correlationId).toBe(ACCEPTED_CORRELATION_ID);
    expect([conflict.httpStatus, server.httpStatus]).toEqual([409, 500]);
  });

  it('new: the backend 409 with data and meta null raises the processing error with its typed result', async () => {
    const body = failedEnvelope('CONFLICT_ERROR', 'extraction types do not match the guide', null);
    const error = processingError((await submitAgainst([{ status: 409, body }])).outcome);

    expect(error.httpStatus).toBe(409);
    expect(error.responseBody).toBe(body);
    expect(error.result.status).toBe(ResponseStatus.Failed);
    expect(error.result.data).toBeNull();
    expect(error.result.meta.correlationId).toBeUndefined();
    expect(error.result.errors).toEqual([
      { error_code: 'CONFLICT_ERROR', description: 'extraction types do not match the guide' },
    ]);
  });

  it('new: a failed envelope without a data key raises the processing error with a typed result', async () => {
    const body = '{"status":"failed","meta":{},"errors":[{"description":"failed"}]}';
    const error = processingError((await submitAgainst([{ status: 500, body }])).outcome);
    expect(error.result.data).toBeNull();
    expect(error.result.errors).toEqual([{ description: 'failed' }]);
    expect(error.responseBody).toBe(body);
  });

  it('new: a non-UUID correlation id is kept as sent (TypeScript reads results without checking formats)', async () => {
    // The plan lists this vector as a malformed-response error. TypeScript's
    // models check no value's format (contract §6), so the typed result is
    // built and the processing error stands; see the task 5 report.
    const body = failedEnvelope('INTERNAL_ERROR', 'boom', { correlationId: 'not-a-uuid' });
    const error = processingError((await submitAgainst([{ status: 500, body }])).outcome);
    expect(error.result.meta.correlationId).toBe('not-a-uuid');
    expect([error.httpStatus, error.responseBody]).toEqual([500, body]);
  });

  it('guard: a FastAPI 422 detail body keeps the native ResponseError', async () => {
    const body = JSON.stringify({ detail: [{ loc: ['body', 'extraction_types', 0], msg: 'bad', type: 'enum' }] });
    const error = nativeError((await submitAgainst([{ status: 422, body }])).outcome);
    expect(error.response.status).toBe(422);
    expect(await error.response.text()).toBe(body);
  });

  it('new: a 500 failed body whose errors is not a list of objects keeps the native ResponseError', async () => {
    for (const body of [
      '{"status":"failed","errors":{}}',
      '{"status":"failed","errors":["upstream unavailable"]}',
    ]) {
      const error = nativeError((await submitAgainst([{ status: 500, body }])).outcome);
      expect(error.response.status).toBe(500);
      expect(await error.response.text()).toBe(body);
    }
  });

  it('new: a 200 failed body whose errors are strings is malformed, not the processing error', async () => {
    const body = '{"status":"failed","data":null,"meta":{},"errors":["upstream unavailable"]}';
    const error = malformedError((await submitAgainst([{ status: 200, body }])).outcome);
    expect([error.httpStatus, error.responseBody]).toEqual([200, body]);
  });

  it('new: a 2xx body that is not a JSON object is malformed', async () => {
    const body = '<html>gateway</html>';
    const error = malformedError((await submitAgainst([{ status: 200, body }])).outcome);
    expect([error.httpStatus, error.responseBody]).toEqual([200, body]);
  });

  it('guard: a 307 without Location keeps the native ResponseError', async () => {
    const error = nativeError((await submitAgainst([{ status: 307, body: '' }])).outcome);
    expect(error.response.status).toBe(307);
    // Regression: the buffered copy turned the empty body into null, so
    // error.response.body.getReader() threw.
    expect(error.response.body).not.toBeNull();
    expect(await error.response.text()).toBe('');
    expect(error.response.bodyUsed).toBe(true);
  });

  it('new: a failure without a description exposes its status and exact raw body', async () => {
    // Spacing and key order as sent, so only the raw text can match.
    const body500 = '{ "status": "failed", "errors": [ { "error_code": "INTERNAL_ERROR" } ], "meta": null }';
    const body200 = '{"errors":[{}],"status":"failed","data":null}';
    const on500 = processingError((await submitAgainst([{ status: 500, body: body500 }])).outcome);
    const on200 = processingError((await submitAgainst([{ status: 200, body: body200 }])).outcome);
    expect([on500.httpStatus, on500.responseBody]).toEqual([500, body500]);
    expect([on200.httpStatus, on200.responseBody]).toEqual([200, body200]);
  });

  it('new: overlapping submits on one client each keep their own status and body', async () => {
    const held = failedEnvelope('PROCESSING_ERROR', 'first');
    const quick = failedEnvelope('INTERNAL_ERROR', 'second', null);
    const release = deferred();
    const firstCaptured = deferred();

    // The helper's capture records the body it read, and the generated
    // reader then parses the buffered copy with `Response.prototype.json`.
    // The first submit's parse waits for `release`, so it is held between
    // capture and error construction while the second runs.
    const json = Response.prototype.json;
    const parse = vi.spyOn(Response.prototype, 'json').mockImplementationOnce(async function (this: Response) {
      firstCaptured.resolve();
      await release.promise;
      return json.call(this);
    });
    const fetchApi = async (_url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const isFirst = (JSON.parse(String(init?.body)) as { url: string }).url.endsWith('/first.pdf');
      return new Response(isFirst ? held : quick, {
        status: isFirst ? 200 : 202,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const client = new GeminaClient('test-api-key', 'https://api.example.test', { fetchApi });

    let second: GeminaProcessingError;
    let firstError: GeminaProcessingError;
    try {
      const first = client
        .submitDocument({ url: 'https://files.example.test/first.pdf' }, EXTRACTION_TYPES)
        .catch((error: unknown) => error);
      await firstCaptured.promise;
      second = processingError(
        await client
          .submitDocument({ url: 'https://files.example.test/second.pdf' }, EXTRACTION_TYPES)
          .catch((error: unknown) => error),
      );
      release.resolve();
      firstError = processingError(await first);
    } finally {
      parse.mockRestore();
    }

    expect([second.httpStatus, second.responseBody]).toEqual([202, quick]);
    expect(second.result.meta.correlationId).toBeUndefined();
    expect([firstError.httpStatus, firstError.responseBody]).toEqual([200, held]);
    expect(firstError.result.meta.correlationId).toBe(ACCEPTED_CORRELATION_ID);
  });

  it('new: an HTTP error whose body breaks mid-read keeps the native ResponseError with its headers', async () => {
    // Regression: the response capture read every body before the generated
    // client could raise its ResponseError, so the read failure escaped in
    // its place and the 429's status and Retry-After were lost. Undici
    // rejects a cut-off body with TypeError("terminated").
    const fetchApi = async (): Promise<Response> =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new TypeError('terminated'));
          },
        }),
        { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '30' } },
      );
    const client = new GeminaClient('test-api-key', 'https://api.example.test', { fetchApi });

    for (const source of [BLOB_SOURCE, { url: 'https://files.example.test/invoice.pdf' }]) {
      const error = nativeError(await client.submitDocument(source, EXTRACTION_TYPES).catch((e: unknown) => e));
      expect(error.response.status).toBe(429);
      expect(error.response.headers.get('Retry-After')).toBe('30');
    }
  });

  it('new: an accepted 202 whose body breaks mid-read raises the native ResponseError with its Location', async () => {
    // Regression: the response capture awaited the 2xx body before recording
    // anything, so a body cut off mid-read escaped as a bare TypeError and
    // the 202's status and Location (the accepted document) were lost.
    const failure = new TypeError('terminated');
    const location = 'https://api.example.test/api/v1/documents/results/correlation/' + ACCEPTED_CORRELATION_ID;
    const fetchApi = async (): Promise<Response> =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"status":"in_pro'));
            controller.error(failure);
          },
        }),
        { status: 202, headers: { 'Content-Type': 'application/json', Location: location } },
      );
    const client = new GeminaClient('test-api-key', 'https://api.example.test', { fetchApi });

    for (const source of [BLOB_SOURCE, { url: 'https://files.example.test/invoice.pdf' }]) {
      const error = nativeError(await client.submitDocument(source, EXTRACTION_TYPES).catch((e: unknown) => e));
      expect(error.response.status).toBe(202);
      expect(error.response.headers.get('Location')).toBe(location);
      // The read failure itself: the body is read once, with no clone.
      expect((error as ResponseError & { cause?: unknown }).cause).toBe(failure);
      // submitDocument rethrew this ResponseError itself: its body read
      // failed the same way, and that failure stays observable.
      await expect(error.response.text()).rejects.toBe(failure);
    }
  });

  it('guard: the node-fetch-like stand-in stalls a clone read while the original is unread', async () => {
    // Why the stand-in below models node-fetch: its clone alone never
    // finishes, and it does once the original is read alongside it.
    const body = 'x'.repeat(500_000);
    const alone = nodeFetchLikeResponse(body, { status: 422 });
    expect(await settledWithin(alone.clone().text(), 200)).toBe('stalled');

    const both = nodeFetchLikeResponse(body, { status: 422 });
    const clone = both.clone();
    expect(await settledWithin(Promise.all([both.text(), clone.text()]), 2_000)).toEqual([body, body]);
  });

  describe('regression: a large body from a node-fetch-like fetchApi is read once', () => {
    // Both helpers read the body from a clone while the original stayed
    // unread. With node-fetch as fetchApi a large body (Astra saw a 455 KB
    // 422) filled the original's buffer, so the clone, and the call, never
    // finished. Each case is bounded, so a stall fails instead of hanging.
    const detail = JSON.stringify({ detail: [{ loc: ['body', 'file'], msg: 'x'.repeat(500_000), type: 'value_error' }] });
    const accepted = JSON.stringify({
      status: 'in_process',
      data: null,
      errors: [],
      meta: { correlationId: ACCEPTED_CORRELATION_ID, externalId: ATTEMPT_ID, padding: 'x'.repeat(500_000) },
    });
    const clientReplying = (status: number, statusText: string, body: string): GeminaClient =>
      new GeminaClient('test-api-key', 'https://api.example.test', {
        fetchApi: async () =>
          nodeFetchLikeResponse(body, { status, statusText, headers: { 'Content-Type': 'application/json' } }),
      });
    const sources: Array<[string, DocumentSource]> = [
      ['file', BLOB_SOURCE],
      ['URL', { url: 'https://files.example.test/invoice.pdf' }],
    ];

    it.each(
      sources.flatMap(([route, source]) => [
        ['submitDocument', route, source],
        ['processDocument', route, source],
      ]) as Array<['submitDocument' | 'processDocument', string, DocumentSource]>,
    )('a 422 from %s (%s route) keeps the native ResponseError with its whole body', async (helper, _, source) => {
      const call = clientReplying(422, 'Unprocessable Entity', detail)[helper](source, EXTRACTION_TYPES);
      const error = nativeError(await settledWithin(call.catch((e: unknown) => e), 2_000));
      // The same status, statusText and headers, and the whole body, readable.
      expect([error.response.status, error.response.statusText]).toEqual([422, 'Unprocessable Entity']);
      expect(error.response.headers.get('Content-Type')).toBe('application/json');
      expect(await error.response.text()).toBe(detail);
    });

    it.each(sources)('a 202 to submitDocument (%s route) returns the accepted result', async (_, source) => {
      const call = clientReplying(202, 'Accepted', accepted).submitDocument(source, EXTRACTION_TYPES);
      const result = await settledWithin(call, 2_000);
      expect(result).not.toBe('stalled');
      expect((result as DocumentProcessingResultOutDTO).meta?.correlationId).toBe(ACCEPTED_CORRELATION_ID);
    });
  });

  it('new: an HTTP error keeps the final url, redirected and type of the response it came from', async () => {
    // Regression: the buffered copy the helpers hand on was built from the
    // status, statusText and headers only, so a 422 after a redirect lost the
    // URL that failed (url "", redirected false, type "default").
    const finalUrl = 'https://api.example.test/api/v1/documents/requests/moved';
    const fetchApi = async (): Promise<Response> => {
      const response = new Response('{"detail":[{"loc":["body"],"msg":"bad","type":"value_error"}]}', {
        status: 422,
        headers: { 'Content-Type': 'application/json' },
      });
      // What fetch reports after following a redirect.
      return Object.defineProperties(response, {
        url: { value: finalUrl },
        redirected: { value: true },
        type: { value: 'basic' },
      });
    };
    const client = new GeminaClient('test-api-key', 'https://api.example.test', { fetchApi });

    for (const call of [
      () => client.submitDocument(BLOB_SOURCE, EXTRACTION_TYPES),
      () => client.processDocument(BLOB_SOURCE, EXTRACTION_TYPES),
    ]) {
      const error = nativeError(await call().catch((e: unknown) => e));
      expect(error.response.status).toBe(422);
      expect([error.response.url, error.response.redirected, error.response.type]).toEqual([finalUrl, true, 'basic']);
    }
  });

  it("guard: a fetchApi's Response subclass with its own constructor still gives the error's status and body", async () => {
    // A library's response class may take other constructor arguments, so the
    // buffered copy must not be built with it (round 17: a 422 read as 200).
    class ShapedResponse extends Response {
      constructor({ payload, code }: { payload: string; code: number }) {
        super(payload, { status: code, headers: { 'Content-Type': 'application/json' } });
      }
    }
    const body = '{"detail":"bad"}';
    const fetchApi = async (): Promise<Response> => new ShapedResponse({ payload: body, code: 422 });
    const client = new GeminaClient('test-api-key', 'https://api.example.test', { fetchApi });

    for (const call of [
      () => client.submitDocument(BLOB_SOURCE, EXTRACTION_TYPES),
      () => client.processDocument(BLOB_SOURCE, EXTRACTION_TYPES),
    ]) {
      const error = nativeError(await call().catch((e: unknown) => e));
      expect(error.response.status).toBe(422);
      expect(await error.response.text()).toBe(body);
    }
  });

  it('new: an HTTP error keeps the headers object of the response it came from', async () => {
    // Regression: the buffered copy rebuilt the headers from the original,
    // and node-fetch's rebuild joins repeated headers such as two Set-Cookie
    // values into one. The original object is passed on instead.
    let sent: Headers | undefined;
    const fetchApi = async (): Promise<Response> => {
      const response = new Response('{"detail":"bad"}', {
        status: 422,
        headers: { 'Content-Type': 'application/json' },
      });
      sent = response.headers;
      return response;
    };
    const client = new GeminaClient('test-api-key', 'https://api.example.test', { fetchApi });

    for (const call of [
      () => client.submitDocument(BLOB_SOURCE, EXTRACTION_TYPES),
      () => client.processDocument(BLOB_SOURCE, EXTRACTION_TYPES),
    ]) {
      const error = nativeError(await call().catch((e: unknown) => e));
      expect(error.response.headers).toBe(sent);
    }
  });

  it('new: an HTTP error whose body a custom fetchApi already read keeps the native ResponseError', async () => {
    // Regression: the capture was a middleware, and the generated client
    // clones the response for every middleware before anyone checks its
    // status, so the clone of the read 503 threw a TypeError in its place.
    const fetchApi = async (): Promise<Response> => {
      const response = new Response('{"detail":"unavailable"}', {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
      });
      await response.text(); // a logging fetch wrapper, say
      return response;
    };
    const client = new GeminaClient('test-api-key', 'https://api.example.test', { fetchApi });

    for (const source of [BLOB_SOURCE, { url: 'https://files.example.test/invoice.pdf' }]) {
      const error = nativeError(await client.submitDocument(source, EXTRACTION_TYPES).catch((e: unknown) => e));
      expect(error.response.status).toBe(503);
      expect(error.response.headers.get('Retry-After')).toBe('30');
    }
  });

  it.each([
    ['an aborted request', new DOMException('This operation was aborted', 'AbortError')],
    ['a timed-out request', new DOMException('The operation timed out', 'TimeoutError')],
    ["a custom fetchApi's own stream error", new Error('upstream proxy reset')],
  ])('new: an HTTP error whose body fails mid-read with %s keeps the native ResponseError', async (_, failure) => {
    // Regression: only a TypeError from the read kept the ResponseError, so
    // an AbortError (an aborted fetch's body) replaced it and the 503's
    // status and headers were lost, in both helpers.
    const fetchApi = async (): Promise<Response> =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(failure);
          },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '30' } },
      );
    const client = new GeminaClient('test-api-key', 'https://api.example.test', { fetchApi });

    for (const source of [BLOB_SOURCE, { url: 'https://files.example.test/invoice.pdf' }]) {
      for (const call of [
        () => client.submitDocument(source, EXTRACTION_TYPES),
        () => client.processDocument(source, EXTRACTION_TYPES),
      ]) {
        const error = nativeError(await call().catch((e: unknown) => e));
        expect(error.response.status).toBe(503);
        expect(error.response.headers.get('Retry-After')).toBe('30');
        // The read failure is still there for the caller to see.
        await expect(error.response.text()).rejects.toBe(failure);
      }
    }
  });

  it('new: a ResponseError whose body an injected DocumentApi already read is rethrown as is', async () => {
    // Regression: cloning a read body throws a TypeError, which replaced the ResponseError.
    const response = new Response(failedEnvelope('INTERNAL_ERROR', 'boom'), { status: 500 });
    await response.text();
    const thrown = new ResponseError(response, 'Response returned an error code');
    const { documents } = makeFakeDocuments(makeResult(ResponseStatus.InProcess), []);
    documents.createDocumentProcessingRequest = async () => {
      throw thrown;
    };

    expect(await makeClient(documents).submitDocument(BLOB_SOURCE, EXTRACTION_TYPES).catch((e: unknown) => e)).toBe(
      thrown,
    );
  });

  it('new: an injected DocumentApi returning a failed result is called once, with no HTTP request', async () => {
    const failed = makeResult(ResponseStatus.Failed);
    const { documents, calls } = makeFakeDocuments(failed, []);
    const fetched: unknown[] = [];
    const client = new GeminaClient('test-api-key', 'https://api.example.test', {
      apis: { documents },
      fetchApi: async (input) => {
        fetched.push(input);
        throw new Error('no request may reach fetch');
      },
    });

    const error = processingError(
      await client.submitDocument(BLOB_SOURCE, EXTRACTION_TYPES).catch((e: unknown) => e),
    );

    expect(calls.submitFile).toHaveLength(1);
    expect(calls.polls).toHaveLength(0);
    expect(fetched).toHaveLength(0);
    expect(error.result).toBe(failed);
    expect(error.httpStatus).toBeUndefined();
    expect(error.responseBody).toBeUndefined();
  });
});

describe('GeminaClient.processDocument — accepted result on an early timeout', () => {
  it('guard: a slow submit followed by a timeout before the first GET carries the accepted result', async () => {
    const accepted = makeResult(ResponseStatus.InProcess, ACCEPTED_CORRELATION_ID);
    const { documents, calls } = makeFakeDocuments(accepted, [makeResult(ResponseStatus.Success)]);
    const slowDocuments = Object.assign(Object.create(documents) as DocumentApi, {
      async createDocumentProcessingRequest(params: unknown) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return documents.createDocumentProcessingRequest(params as never);
      },
    });
    const { sleepFn } = makeFakeSleep();

    const error = await makeClient(slowDocuments)
      .processDocument(BLOB_SOURCE, EXTRACTION_TYPES, { timeoutSeconds: 0.5, sleepFn, random: () => 0.5 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminaTimeoutError);
    expect((error as GeminaTimeoutError).correlationId).toBe(ACCEPTED_CORRELATION_ID);
    expect((error as GeminaTimeoutError).lastResult).toBe(accepted);
    expect(calls.polls).toHaveLength(0);
  });
});

/** A promise with its resolver exposed. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// waitForProcessingResult — wait on a saved correlation id (0.19.0)
// ---------------------------------------------------------------------------

/** A ResponseError whose response carries `body` as JSON with `status`. */
function httpErrorWithBody(body: unknown, status: number): ResponseError {
  return new ResponseError(
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
    'Response returned an error code',
  );
}

/** A DocumentApi fake whose submits must never run and whose polls follow `script` (the last step repeats). */
function makePollOnlyDocuments(script: Array<Error | DocumentProcessingResultOutDTO>): {
  documents: DocumentApi;
  polls: Array<{ correlationId: string }>;
} {
  const polls: Array<{ correlationId: string }> = [];
  const fake = {
    async createDocumentProcessingRequest() {
      throw new Error('fake DocumentApi: waitForProcessingResult must not submit');
    },
    async createWebDocumentProcessingRequest() {
      throw new Error('fake DocumentApi: waitForProcessingResult must not submit');
    },
    async getDocumentProcessingResultByCorrelationId(params: { correlationId: string }) {
      polls.push(params);
      const step = script[Math.min(polls.length, script.length) - 1];
      if (step instanceof Error) {
        throw step;
      }
      return step;
    },
  };
  return { documents: fake as unknown as DocumentApi, polls };
}

const SAVED_CORRELATION_ID = '7d3e1f20-4b5c-4a6d-8e9f-0a1b2c3d4e5f';

describe('GeminaClient.waitForProcessingResult', () => {
  it('new: polls the saved id with GETs only until success, on the backoff schedule', async () => {
    const success = makeResult(ResponseStatus.Success, SAVED_CORRELATION_ID);
    const { documents, polls } = makePollOnlyDocuments([
      makeResult(ResponseStatus.Pending, SAVED_CORRELATION_ID),
      makeResult(ResponseStatus.InProcess, SAVED_CORRELATION_ID),
      success,
    ]);
    const { sleepFn, waits } = makeFakeSleep();

    const result = await makeClient(documents).waitForProcessingResult(SAVED_CORRELATION_ID, {
      sleepFn,
      random: () => 0.5, // jitter factor 1.0
    });

    expect(result).toBe(success);
    expect(polls).toEqual([
      { correlationId: SAVED_CORRELATION_ID },
      { correlationId: SAVED_CORRELATION_ID },
      { correlationId: SAVED_CORRELATION_ID },
    ]);
    expect(waits).toHaveLength(3);
    expect(waits[0]).toBeCloseTo(2.0, 9);
    expect(waits[1]).toBeCloseTo(3.0, 9);
    expect(waits[2]).toBeCloseTo(4.5, 9);
  });

  it('new: a terminal partial result is returned', async () => {
    const partial = makeResult(ResponseStatus.Partial, SAVED_CORRELATION_ID);
    const { documents } = makePollOnlyDocuments([partial]);
    const { sleepFn } = makeFakeSleep();

    expect(await makeClient(documents).waitForProcessingResult(SAVED_CORRELATION_ID, { sleepFn })).toBe(partial);
  });

  it('new: a failed result served as a 500 raises GeminaProcessingError at once', async () => {
    const failedBody = {
      status: 'failed',
      data: null,
      meta: { correlationId: SAVED_CORRELATION_ID },
      errors: [{ error_code: 'PROCESSING_ERROR', description: 'boom' }],
    };
    const { documents, polls } = makePollOnlyDocuments([httpErrorWithBody(failedBody, 500)]);
    const { sleepFn } = makeFakeSleep();

    const error = await makeClient(documents)
      .waitForProcessingResult(SAVED_CORRELATION_ID, { sleepFn, random: () => 0.5 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminaProcessingError);
    expect((error as GeminaProcessingError).result.errors).toEqual(failedBody.errors);
    expect(polls).toHaveLength(1);
  });

  it('new: a failed result in a 200 raises GeminaProcessingError', async () => {
    const failed = makeResult(ResponseStatus.Failed, SAVED_CORRELATION_ID);
    const { documents } = makePollOnlyDocuments([failed]);
    const { sleepFn } = makeFakeSleep();

    const error = await makeClient(documents)
      .waitForProcessingResult(SAVED_CORRELATION_ID, { sleepFn })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminaProcessingError);
    expect((error as GeminaProcessingError).result).toBe(failed);
  });

  it('new: the timeout carries the id and the last polled result', async () => {
    const second = makeResult(ResponseStatus.InProcess, SAVED_CORRELATION_ID);
    const { documents, polls } = makePollOnlyDocuments([
      makeResult(ResponseStatus.Pending, SAVED_CORRELATION_ID),
      second,
    ]);
    const { sleepFn } = makeFakeSleep();

    // waits (jitter 1.0): 2 + 3 fit in 7s; the third is capped at the 2s left.
    const error = await makeClient(documents)
      .waitForProcessingResult(SAVED_CORRELATION_ID, { timeoutSeconds: 7, sleepFn, random: () => 0.5 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminaTimeoutError);
    expect((error as GeminaTimeoutError).correlationId).toBe(SAVED_CORRELATION_ID);
    expect((error as GeminaTimeoutError).lastResult).toBe(second);
    expect((error as GeminaTimeoutError).message).toContain('waitForProcessingResult');
    expect((error as GeminaTimeoutError).message).toContain(SAVED_CORRELATION_ID);
    expect(polls).toHaveLength(2);
  });

  it('new: an oversized first wait is capped at the deadline, then the timeout, with no poll and no last result', async () => {
    const { documents, polls } = makePollOnlyDocuments([makeResult(ResponseStatus.Pending)]);
    const { sleepFn, waits } = makeFakeSleep();

    // The first wait (2s) is longer than the whole 1s budget: it is cut to 1s.
    const error = await makeClient(documents)
      .waitForProcessingResult(SAVED_CORRELATION_ID, { timeoutSeconds: 1, sleepFn, random: () => 0.5 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminaTimeoutError);
    expect((error as GeminaTimeoutError).correlationId).toBe(SAVED_CORRELATION_ID);
    expect((error as GeminaTimeoutError).lastResult).toBeUndefined();
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeCloseTo(1, 3); // 1s less the real time the call took
    expect(polls).toHaveLength(0);
  });

  it('new: an empty correlation id is rejected before any request', async () => {
    const { documents, polls } = makePollOnlyDocuments([makeResult(ResponseStatus.Pending)]);
    const { sleepFn } = makeFakeSleep();

    const error = await makeClient(documents)
      .waitForProcessingResult('', { sleepFn, random: () => 0.5 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminaError);
    expect(error).not.toBeInstanceOf(GeminaTimeoutError);
    expect((error as GeminaError).message).toContain('correlationId');
    expect(polls).toHaveLength(0);
  });

  it('new: transient blips are retried, and three in a row rethrow the last unchanged', async () => {
    const success = makeResult(ResponseStatus.Success, SAVED_CORRELATION_ID);
    const blip = () => httpErrorWithBody('upstream connect error', 503);
    const recovered = makePollOnlyDocuments([blip(), blip(), success]);
    const { sleepFn } = makeFakeSleep();
    expect(
      await makeClient(recovered.documents).waitForProcessingResult(SAVED_CORRELATION_ID, { sleepFn, random: () => 0.5 }),
    ).toBe(success);

    const last = new TypeError('fetch failed (3)');
    const failing = makePollOnlyDocuments([blip(), new TypeError('fetch failed (2)'), last]);
    const error = await makeClient(failing.documents)
      .waitForProcessingResult(SAVED_CORRELATION_ID, { sleepFn, random: () => 0.5 })
      .catch((e: unknown) => e);
    expect(error).toBe(last);
    expect(failing.polls).toHaveLength(3);
  });
});

// ---------------------------------------------------------------------------
// waitForIndexingReady — wait until one document is searchable (0.19.0)
// ---------------------------------------------------------------------------

/** A RetrievalApi fake: records each query and answers with `script` (the last step repeats). */
function makeFakeRetrieval(script: Array<Error | QueryMetaDTO>): {
  retrieval: RetrievalApi;
  queries: RetrievalQueryRequest[];
} {
  const queries: RetrievalQueryRequest[] = [];
  const fake = {
    async retrievalQuery(params: RetrievalQueryRequest) {
      queries.push(params);
      const step = script[Math.min(queries.length, script.length) - 1];
      if (step instanceof Error) {
        throw step;
      }
      return { items: [], meta: step };
    },
  };
  return { retrieval: fake as unknown as RetrievalApi, queries };
}

function indexingMeta(indexingState: string | undefined): QueryMetaDTO {
  return {
    mode: 'structured',
    count: 1,
    limit: 1,
    indexingReady: indexingState === undefined ? undefined : indexingState === 'ready',
    indexingState: indexingState as QueryMetaDTO['indexingState'],
  };
}

function indexingClient(retrieval: RetrievalApi): GeminaClient {
  return new GeminaClient('test-api-key', 'https://api.example.test', { apis: { retrieval } });
}

function indexingError(outcome: unknown): GeminaIndexingError {
  expect(outcome).toBeInstanceOf(GeminaIndexingError);
  return outcome as GeminaIndexingError;
}

describe('GeminaClient.waitForIndexingReady', () => {
  it('new: sends one structured query with limit 1 and the exact externalId and endUserId', async () => {
    const ready = indexingMeta('ready');
    const { retrieval, queries } = makeFakeRetrieval([ready]);
    const { sleepFn } = makeFakeSleep();

    const meta = await indexingClient(retrieval).waitForIndexingReady('inv-42', {
      endUserId: 'user-7',
      sleepFn,
    });

    expect(meta).toBe(ready);
    expect(queries).toEqual([
      {
        retrievalQueryInDTO: {
          mode: 'structured',
          limit: 1,
          filters: { externalId: 'inv-42', endUserId: 'user-7' },
        },
      },
    ]);
  });

  it('new: without an endUserId the filters carry no endUserId key (a pinned token supplies it)', async () => {
    const { retrieval, queries } = makeFakeRetrieval([indexingMeta('ready')]);
    const { sleepFn } = makeFakeSleep();

    await indexingClient(retrieval).waitForIndexingReady('inv-42', { sleepFn });

    expect(queries[0].retrievalQueryInDTO.filters).toEqual({ externalId: 'inv-42' });
    expect('endUserId' in (queries[0].retrievalQueryInDTO.filters ?? {})).toBe(false);
  });

  it('new: on the wire, POST /api/v1/retrieval/query carries exactly the structured query', async () => {
    const reply = JSON.stringify({ items: [], meta: { mode: 'structured', count: 1, indexingReady: true, indexingState: 'ready' } });
    const { outcome, requests } = await withScriptedServer([{ status: 200, body: reply }], (baseUrl) =>
      new GeminaClient('test-api-key', baseUrl).waitForIndexingReady('inv-42', {
        endUserId: 'user-7',
        sleepFn: async () => undefined,
      }),
    );

    expect(outcome.indexingState).toBe('ready');
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('POST');
    expect(requests[0].url).toBe('/api/v1/retrieval/query');
    expect(JSON.parse(requests[0].raw)).toEqual({
      mode: 'structured',
      limit: 1,
      filters: { externalId: 'inv-42', endUserId: 'user-7' },
    });
  });

  it('new: preparing, preparing, then ready returns the ready meta on the backoff schedule', async () => {
    const ready = indexingMeta('ready');
    const { retrieval, queries } = makeFakeRetrieval([indexingMeta('preparing'), indexingMeta('preparing'), ready]);
    const { sleepFn, waits } = makeFakeSleep();

    const meta = await indexingClient(retrieval).waitForIndexingReady('inv-42', {
      endUserId: 'user-7',
      sleepFn,
      random: () => 0.5,
    });

    expect(meta).toBe(ready);
    expect(queries).toHaveLength(3);
    expect(waits).toHaveLength(3);
    expect(waits[0]).toBeCloseTo(2.0, 9);
    expect(waits[1]).toBeCloseTo(3.0, 9);
    expect(waits[2]).toBeCloseTo(4.5, 9);
  });

  it('new: unavailable raises at once, with the scope and the meta', async () => {
    const unavailable = indexingMeta('unavailable');
    const { retrieval, queries } = makeFakeRetrieval([unavailable, indexingMeta('ready')]);
    const { sleepFn } = makeFakeSleep();

    const error = indexingError(
      await indexingClient(retrieval)
        .waitForIndexingReady('inv-42', { endUserId: 'user-7', sleepFn })
        .catch((e: unknown) => e),
    );

    expect(error.reason).toBe('unavailable');
    expect(error.externalId).toBe('inv-42');
    expect(error.endUserId).toBe('user-7');
    expect(error.lastMeta).toBe(unavailable);
    expect(error.message).toContain('inv-42');
    expect(error).toBeInstanceOf(GeminaError);
    expect(queries).toHaveLength(1);
  });

  it('new: no indexingState raises no_state at once and says to pass endUserId', async () => {
    const stateless = indexingMeta(undefined);
    const { retrieval, queries } = makeFakeRetrieval([stateless]);
    const { sleepFn } = makeFakeSleep();

    const error = indexingError(
      await indexingClient(retrieval).waitForIndexingReady('inv-42', { sleepFn }).catch((e: unknown) => e),
    );

    expect(error.reason).toBe('no_state');
    expect(error.endUserId).toBeUndefined();
    expect(error.lastMeta).toBe(stateless);
    expect(error.message).toContain('endUserId');
    expect(queries).toHaveLength(1);
  });

  it('new: an indexingState this SDK does not know raises unknown_state at once', async () => {
    const unknown = indexingMeta('archived');
    const { retrieval, queries } = makeFakeRetrieval([unknown]);
    const { sleepFn } = makeFakeSleep();

    const error = indexingError(
      await indexingClient(retrieval)
        .waitForIndexingReady('inv-42', { endUserId: 'user-7', sleepFn })
        .catch((e: unknown) => e),
    );

    expect(error.reason).toBe('unknown_state');
    expect(error.lastMeta).toBe(unknown);
    expect(error.message).toContain('archived');
    expect(queries).toHaveLength(1);
  });

  it('new: the timeout names the scope and carries the last meta', async () => {
    const preparing = indexingMeta('preparing');
    const { retrieval, queries } = makeFakeRetrieval([indexingMeta('preparing'), preparing]);
    const { sleepFn } = makeFakeSleep();

    const error = indexingError(
      await indexingClient(retrieval)
        .waitForIndexingReady('inv-42', { endUserId: 'user-7', timeoutSeconds: 7, sleepFn, random: () => 0.5 })
        .catch((e: unknown) => e),
    );

    expect(error.reason).toBe('timeout');
    expect(error.externalId).toBe('inv-42');
    expect(error.endUserId).toBe('user-7');
    expect(error.lastMeta).toBe(preparing);
    expect(error.message).toContain('inv-42');
    expect(error.message).toContain('user-7');
    expect(queries).toHaveLength(2);
  });

  it('new: a 503 blip is retried, and three failures in a row rethrow the last unchanged', async () => {
    const ready = indexingMeta('ready');
    const blip = () => httpErrorWithBody('upstream connect error', 503);
    const recovered = makeFakeRetrieval([blip(), ready]);
    const { sleepFn } = makeFakeSleep();
    expect(
      await indexingClient(recovered.retrieval).waitForIndexingReady('inv-42', { endUserId: 'user-7', sleepFn }),
    ).toBe(ready);

    const last = httpErrorWithBody('{"detail":"rate limited"}', 429);
    const failing = makeFakeRetrieval([blip(), blip(), last]);
    const error = await indexingClient(failing.retrieval)
      .waitForIndexingReady('inv-42', { endUserId: 'user-7', sleepFn })
      .catch((e: unknown) => e);
    expect(error).toBe(last);
    expect(failing.queries).toHaveLength(3);
  });

  it('new: a query response without meta is the malformed-response error, at once', async () => {
    const { outcome, requests } = await withScriptedServer([{ status: 200, body: '{"items":[]}' }], (baseUrl) =>
      new GeminaClient('test-api-key', baseUrl)
        .waitForIndexingReady('inv-42', { endUserId: 'user-7', sleepFn: async () => undefined })
        .catch((e: unknown) => e),
    );

    expect(outcome).toBeInstanceOf(GeminaError);
    expect(outcome).not.toBeInstanceOf(GeminaIndexingError);
    expect((outcome as GeminaError).message).toBe(
      'Malformed server response: the retrieval query response has no meta',
    );
    expect(requests).toHaveLength(1);
  });

  it('new: a query response of JSON null is the malformed-response error, at once', async () => {
    const { outcome, requests } = await withScriptedServer([{ status: 200, body: 'null' }], (baseUrl) =>
      new GeminaClient('test-api-key', baseUrl)
        .waitForIndexingReady('inv-42', { endUserId: 'user-7', sleepFn: async () => undefined })
        .catch((e: unknown) => e),
    );

    expect(outcome).toBeInstanceOf(GeminaError);
    expect(outcome).not.toBeInstanceOf(GeminaIndexingError);
    expect((outcome as GeminaError).message).toBe(
      'Malformed server response: the retrieval query response has no meta',
    );
    expect(requests).toHaveLength(1);
  });

  it('new: an empty externalId is rejected before any request', async () => {
    const { retrieval, queries } = makeFakeRetrieval([indexingMeta('ready')]);

    const error = await indexingClient(retrieval).waitForIndexingReady('').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminaError);
    expect(error).not.toBeInstanceOf(GeminaIndexingError);
    expect(queries).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// processDocument reads a failed submit as submitDocument does (0.19.0)
// ---------------------------------------------------------------------------

describe('GeminaClient.processDocument — failed submit envelope', () => {
  async function processAgainst(replies: ScriptedReply[]): Promise<{ outcome: unknown; requests: CapturedRequest[] }> {
    return withScriptedServer(replies, (baseUrl) =>
      new GeminaClient('test-api-key', baseUrl)
        .processDocument(BLOB_SOURCE, EXTRACTION_TYPES)
        .catch((error: unknown) => error),
    );
  }

  it('new: the backend 409 with data and meta null raises the processing error with its status and body', async () => {
    const body = failedEnvelope('CONFLICT_ERROR', 'extraction types do not match the guide', null);
    const { outcome, requests } = await processAgainst([{ status: 409, body }]);
    const error = processingError(outcome);

    expect(error.httpStatus).toBe(409);
    expect(error.responseBody).toBe(body);
    expect(error.result.meta.correlationId).toBeUndefined();
    expect(error.result.errors).toEqual([
      { error_code: 'CONFLICT_ERROR', description: 'extraction types do not match the guide' },
    ]);
    expect(requests).toHaveLength(1); // never polled
  });

  it('new: a 401 envelope on the submit raises the processing error with its status', async () => {
    const body = failedEnvelope('AUTHENTICATION_ERROR', 'Invalid API key', null);
    const error = processingError((await processAgainst([{ status: 401, body }])).outcome);
    expect([error.httpStatus, error.responseBody]).toEqual([401, body]);
  });

  it('new: a 500 failed body whose errors is not a list of objects keeps the native ResponseError', async () => {
    for (const body of [
      '{"status":"failed","data":null,"meta":{},"errors":{}}',
      '{"status":"failed","data":null,"meta":{},"errors":["upstream unavailable"]}',
    ]) {
      const error = nativeError((await processAgainst([{ status: 500, body }])).outcome);
      expect(error.response.status).toBe(500);
      expect(await error.response.text()).toBe(body);
    }
  });
});

// ---------------------------------------------------------------------------
// One deadline rule for every wait (contract §2 "One wait schedule", 0.19.0)
// ---------------------------------------------------------------------------

describe('pollUntil — the deadline', () => {
  it('new: the first wait honours maxIntervalSeconds', async () => {
    const { documents } = makePollOnlyDocuments([makeResult(ResponseStatus.Success, SAVED_CORRELATION_ID)]);
    const { sleepFn, waits } = makeFakeSleep();

    await makeClient(documents).waitForProcessingResult(SAVED_CORRELATION_ID, {
      initialIntervalSeconds: 60,
      maxIntervalSeconds: 5,
      sleepFn,
      random: () => 0.5, // jitter factor 1.0
    });

    expect(waits).toEqual([5]);
  });

  it('new: a request slower than the budget ends the wait with the timeout at the deadline, and no request follows it', async () => {
    const pending = makeResult(ResponseStatus.Pending, SAVED_CORRELATION_ID);
    const inits: unknown[] = [];
    const fake = {
      // Ignores the abort signal: a transport that can't be cut is no longer
      // waited for past the deadline, so its late reply is never seen.
      async getDocumentProcessingResultByCorrelationId(_params: unknown, init: unknown) {
        inits.push(init);
        await new Promise((resolve) => setTimeout(resolve, 600));
        return pending;
      },
    } as unknown as DocumentApi;
    const { sleepFn } = makeFakeSleep();

    const startedAt = performance.now();
    const error = await makeClient(fake)
      .waitForProcessingResult(SAVED_CORRELATION_ID, {
        timeoutSeconds: 0.2,
        initialIntervalSeconds: 0.01,
        sleepFn,
        random: () => 0.5,
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminaTimeoutError);
    expect((error as GeminaTimeoutError).lastResult).toBeUndefined();
    expect(performance.now() - startedAt).toBeLessThan(550);
    expect(inits).toHaveLength(1);
    expect((inits[0] as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  for (const helper of ['waitForProcessingResult', 'waitForIndexingReady'] as const) {
    it(`new: ${helper} times out on schedule while the credential provider is still pending`, async () => {
      // The generated call awaits the API key provider before it reaches
      // fetch, so the abort signal alone can't end this poll.
      let release: (key: string) => void = () => undefined;
      let released = false;
      const blocked = new Promise<string>((resolve) => {
        release = (key) => {
          released = true;
          resolve(key);
        };
      });
      const fetched: string[] = [];
      const fetchApi = async (url: RequestInfo | URL) => {
        fetched.push(String(url));
        return new Response('{}', { status: 503 });
      };
      const client = new GeminaClient('', 'http://127.0.0.1:9', {
        configuration: new Configuration({ basePath: 'http://127.0.0.1:9', apiKey: () => blocked, fetchApi }),
      });
      const options = { timeoutSeconds: 0.1, initialIntervalSeconds: 0.01 };

      const startedAt = performance.now();
      const error = await (helper === 'waitForProcessingResult'
        ? client.waitForProcessingResult(SAVED_CORRELATION_ID, options)
        : client.waitForIndexingReady('inv-42', { ...options, endUserId: 'user-7' })
      ).catch((e: unknown) => e);
      const elapsedMs = performance.now() - startedAt;

      if (helper === 'waitForProcessingResult') {
        expect(error).toBeInstanceOf(GeminaTimeoutError);
      } else {
        expect(indexingError(error).reason).toBe('timeout');
      }
      expect(released).toBe(false);
      expect(elapsedMs).toBeLessThan(1000);

      // Released late, the abandoned poll settles quietly (no unhandled
      // rejection fails the run) and its request goes out already aborted.
      release('late-key');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetched.length).toBeLessThanOrEqual(1);
    });
  }

  it('new: the deadline is armed before the poll starts, so a credential provider that works synchronously first does not move it', async () => {
    // The provider spends 110 ms before it returns (still pending): that
    // time counts toward the 200 ms deadline, so the wait ends near 200 ms,
    // not 110 ms past it.
    let provided = 0;
    const apiKey = () => {
      provided += 1;
      const busyUntil = performance.now() + 110;
      while (performance.now() < busyUntil) {
        // synchronous work
      }
      return new Promise<string>(() => undefined);
    };
    const fetchApi = async () => new Response('{}', { status: 503 });
    const client = new GeminaClient('', 'http://127.0.0.1:9', {
      configuration: new Configuration({ basePath: 'http://127.0.0.1:9', apiKey, fetchApi }),
    });

    const startedAt = performance.now();
    const error = await client
      .waitForProcessingResult(SAVED_CORRELATION_ID, {
        timeoutSeconds: 0.2,
        initialIntervalSeconds: 0.01,
        random: () => 0.5,
      })
      .catch((e: unknown) => e);
    const elapsedMs = performance.now() - startedAt;

    expect(error).toBeInstanceOf(GeminaTimeoutError);
    expect(provided).toBe(1);
    expect(elapsedMs).toBeGreaterThanOrEqual(195);
    expect(elapsedMs).toBeLessThan(270);
  });

  it("new: an error whose body is still arriving at the deadline is not waited for: the timeout, at the deadline", async () => {
    // The 403's status and headers come at once and its body 300 ms later:
    // reading that body to classify the error is part of the poll, so the
    // 100 ms wait ends with the timeout, not the 403 after the body.
    const body = credential403('ACCESS_DENIED_ERROR', 'Access Denied: API Key has been revoked or expired.');
    const fetchApi = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(new TextEncoder().encode(body));
              controller.close();
            }, 300);
          },
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      );
    const client = new GeminaClient('test-api-key', 'http://127.0.0.1:9', { fetchApi });

    const startedAt = performance.now();
    const error = await client
      .waitForProcessingResult(SAVED_CORRELATION_ID, {
        timeoutSeconds: 0.1,
        initialIntervalSeconds: 0.01,
        random: () => 0.5,
      })
      .catch((e: unknown) => e);
    const elapsedMs = performance.now() - startedAt;

    expect(error).toBeInstanceOf(GeminaTimeoutError);
    expect(elapsedMs).toBeGreaterThanOrEqual(95);
    expect(elapsedMs).toBeLessThan(200);
    // Let the abandoned body arrive inside the test: its read settles quietly.
    await new Promise((resolve) => setTimeout(resolve, 300));
  });

  it('new: a third failure in a row that ends past the deadline is the timeout, not the failure', async () => {
    const blip = () => httpErrorWithBody('upstream connect error', 503);
    let attempts = 0;
    const fake = {
      async getDocumentProcessingResultByCorrelationId() {
        attempts++;
        if (attempts < 3) {
          throw blip();
        }
        // The third attempt fails only after the whole budget has gone by.
        await new Promise((resolve) => setTimeout(resolve, 400));
        throw new TypeError('fetch failed');
      },
    } as unknown as DocumentApi;
    const { sleepFn } = makeFakeSleep();

    const error = await makeClient(fake)
      .waitForProcessingResult(SAVED_CORRELATION_ID, {
        timeoutSeconds: 0.2,
        initialIntervalSeconds: 0.01,
        sleepFn,
        random: () => 0.5,
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminaTimeoutError);
    expect((error as GeminaTimeoutError).lastResult).toBeUndefined();
    expect('cause' in (error as object)).toBe(false); // TypeScript doesn't chain the last failure
    expect(attempts).toBe(3);
  });

  it('new: a third failed readiness query in a row that ends past the deadline is the timeout', async () => {
    const blip = () => httpErrorWithBody('upstream connect error', 503);
    let attempts = 0;
    const fake = {
      async retrievalQuery() {
        attempts++;
        if (attempts < 3) {
          throw blip();
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
        throw new TypeError('fetch failed');
      },
    } as unknown as RetrievalApi;
    const { sleepFn } = makeFakeSleep();

    const error = indexingError(
      await indexingClient(fake)
        .waitForIndexingReady('inv-42', {
          endUserId: 'user-7',
          timeoutSeconds: 0.2,
          initialIntervalSeconds: 0.01,
          sleepFn,
          random: () => 0.5,
        })
        .catch((e: unknown) => e),
    );

    expect(error.reason).toBe('timeout');
    expect('cause' in error).toBe(false); // TypeScript doesn't chain the last failure
    expect(attempts).toBe(3);
  });

  it('new: on the wire, a result poll that never answers is cut at the deadline', async () => {
    let requests = 0;
    const server = createServer(() => {
      requests++; // never answers
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const startedAt = performance.now();
      const error = await new GeminaClient('test-api-key', `http://127.0.0.1:${port}`)
        .waitForProcessingResult(SAVED_CORRELATION_ID, { timeoutSeconds: 0.5, initialIntervalSeconds: 0.05 })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(GeminaTimeoutError);
      expect((error as GeminaTimeoutError).lastResult).toBeUndefined();
      expect(performance.now() - startedAt).toBeLessThan(3000);
      expect(requests).toBeGreaterThanOrEqual(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('new: on the wire, a readiness query that never answers is cut at the deadline', async () => {
    let requests = 0;
    const server = createServer(() => {
      requests++; // never answers
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const startedAt = performance.now();
      const error = indexingError(
        await new GeminaClient('test-api-key', `http://127.0.0.1:${port}`)
          .waitForIndexingReady('inv-42', { endUserId: 'user-7', timeoutSeconds: 0.5, initialIntervalSeconds: 0.05 })
          .catch((e: unknown) => e),
      );

      expect(error.reason).toBe('timeout');
      expect(performance.now() - startedAt).toBeLessThan(3000);
      expect(requests).toBeGreaterThanOrEqual(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

// ---------------------------------------------------------------------------
// The poll's reading of a failed body (contract §2 step 4a, 0.19.0)
// ---------------------------------------------------------------------------

/** The API's 403 bodies for a rejected API key, as production sends them. */
function credential403(errorCode: string, description: string): string {
  return JSON.stringify({
    servedAt: '2026-12-02T10:00:00.000000',
    servedAtTimestamp: 1796205600.0,
    createdAt: null,
    createdAtTimestamp: null,
    status: 'failed',
    meta: { externalId: null, correlationId: null, userId: null },
    data: null,
    errors: [{ error_code: errorCode, description }],
  });
}

const CREDENTIAL_403_BODIES = {
  'revoked key': credential403(
    'ACCESS_DENIED_ERROR',
    'Access Denied: API Key has been revoked or expired. Create a key at https://console.gemina.co/api-keys',
  ),
  'source IP outside the allowlist': credential403(
    'IP_NOT_ALLOWED',
    "IP Not Allowed: Access Denied: source IP not in this API key's IP allowlist. Add the IP to the allowlist or disable it. Manage keys at https://console.gemina.co/api-keys",
  ),
};

describe('polling a failed body: only a result with meta is terminal', () => {
  /** processDocument's fake: the submit is accepted, the polls follow `script`. */
  function acceptedThenPolls(script: Array<Error | DocumentProcessingResultOutDTO>): {
    documents: DocumentApi;
    polls: Array<{ correlationId: string }>;
  } {
    const { documents, polls } = makePollOnlyDocuments(script);
    const fake = {
      async createDocumentProcessingRequest() {
        return makeResult(ResponseStatus.Pending, SAVED_CORRELATION_ID);
      },
      getDocumentProcessingResultByCorrelationId: documents.getDocumentProcessingResultByCorrelationId,
    };
    return { documents: fake as unknown as DocumentApi, polls };
  }

  const waits = {
    processDocument: (documents: DocumentApi) =>
      makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, makeFakeSleep()),
    waitForProcessingResult: (documents: DocumentApi) =>
      makeClient(documents).waitForProcessingResult(SAVED_CORRELATION_ID, makeFakeSleep()),
  };

  for (const [helper, run] of Object.entries(waits)) {
    for (const [status, code] of [
      [401, 'AUTHENTICATION_ERROR'],
      [429, 'RATE_LIMIT_ERROR'],
    ] as const) {
      it(`new: ${helper} retries a ${status} envelope with meta null, and the third in a row is rethrown unchanged`, async () => {
        const envelope = () => httpErrorWithBody(failedEnvelope(code, 'try again', null), status);
        const last = envelope();
        const { documents, polls } = acceptedThenPolls([envelope(), envelope(), last]);

        const error = await run(documents).catch((e: unknown) => e);

        expect(error).toBe(last);
        expect(nativeError(error).response.status).toBe(status);
        expect(polls).toHaveLength(3);
      });

      it(`new: ${helper} recovers after a ${status} envelope with meta null`, async () => {
        const success = makeResult(ResponseStatus.Success, SAVED_CORRELATION_ID);
        const envelope = httpErrorWithBody(failedEnvelope(code, 'try again', null), status);
        const { documents, polls } = acceptedThenPolls([envelope, success]);

        expect(await run(documents)).toBe(success);
        expect(polls).toHaveLength(2);
      });
    }

    it(`new: ${helper} rethrows the lookup 404 (CORRELATION_NOT_FOUND_ERROR) at once, as the native error`, async () => {
      // The API's answer for a correlation that is missing or not the
      // caller's (production strips `detail`): `meta` is an object, yet it
      // is no processing result.
      const lookupBody = JSON.stringify({
        status: 'failed',
        meta: { externalId: null, correlationId: SAVED_CORRELATION_ID, userId: null },
        data: null,
        errors: [{ error_code: 'CORRELATION_NOT_FOUND_ERROR', description: 'Unable to locate the requested correlation.' }],
        servedAt: '2026-12-02T10:00:00.000000',
        servedAtTimestamp: 1796205600.0,
      });
      const lookup = httpErrorWithBody(lookupBody, 404);
      const { documents, polls } = acceptedThenPolls([lookup]);

      const error = await run(documents).catch((e: unknown) => e);

      expect(error).toBe(lookup);
      expect(nativeError(error).response.status).toBe(404);
      expect(await nativeError(error).response.text()).toBe(lookupBody);
      expect(polls).toHaveLength(1);
    });

    for (const [name, body] of Object.entries(CREDENTIAL_403_BODIES)) {
      it(`new: ${helper} rethrows the 403 for a ${name} at once, as the native error`, async () => {
        // The API's answer when it rejects the API key (production strips
        // `detail`): `meta` is built from the key fingerprint detail, so it
        // is an object of nulls, yet it is no processing result.
        const rejected = httpErrorWithBody(body, 403);
        const { documents, polls } = acceptedThenPolls([rejected, makeResult(ResponseStatus.Success, SAVED_CORRELATION_ID)]);

        const error = await run(documents).catch((e: unknown) => e);

        expect(error).toBe(rejected);
        expect(nativeError(error).response.status).toBe(403);
        expect(await nativeError(error).response.text()).toBe(body);
        expect(polls).toHaveLength(1);
      });
    }

    it(`new: ${helper} keeps a failed result served as a 403 under another error code as the processing error`, async () => {
      const failedBody = {
        status: 'failed',
        data: null,
        meta: { correlationId: SAVED_CORRELATION_ID },
        errors: [{ error_code: 'EXTRACTION_ERROR', description: 'The model refused the page.' }],
      };
      const { documents, polls } = acceptedThenPolls([httpErrorWithBody(failedBody, 403)]);

      const error = await run(documents).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(GeminaProcessingError);
      expect((error as GeminaProcessingError).result.errors).toEqual(failedBody.errors);
      expect(polls).toHaveLength(1);
    });

    it(`guard: ${helper} retries a 403 without the envelope, and the third in a row is rethrown unchanged`, async () => {
      const page = () => httpErrorWithBody('<html>Forbidden</html>', 403);
      const last = page();
      const { documents, polls } = acceptedThenPolls([page(), page(), last]);

      const error = await run(documents).catch((e: unknown) => e);

      expect(error).toBe(last);
      expect(polls).toHaveLength(3);
    });

    it(`new: ${helper} keeps a failed result served as a 404 under another error code as the processing error`, async () => {
      const failedBody = {
        status: 'failed',
        data: null,
        meta: { correlationId: SAVED_CORRELATION_ID },
        errors: [{ error_code: 'DOCUMENT_NOT_FOUND_ERROR', description: 'The source document is gone.' }],
      };
      const { documents, polls } = acceptedThenPolls([httpErrorWithBody(failedBody, 404)]);

      const error = await run(documents).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(GeminaProcessingError);
      expect((error as GeminaProcessingError).result.errors).toEqual(failedBody.errors);
      expect(polls).toHaveLength(1);
    });

    it(`new: ${helper} keeps the native error for a failed body the result model can't read`, async () => {
      const unreadable = () =>
        httpErrorWithBody(
          { status: 'failed', errors: [{}], meta: { correlationId: SAVED_CORRELATION_ID }, data: { extractions: 1 } },
          500,
        );
      const last = unreadable();
      const { documents, polls } = acceptedThenPolls([unreadable(), unreadable(), last]);

      const error = await run(documents).catch((e: unknown) => e);

      expect(error).toBe(last);
      expect(polls).toHaveLength(3);
    });
  }

  it('new: a lookup 404 that would arrive after the deadline is not waited for: the timeout', async () => {
    // The wait stops waiting for a poll at the deadline (review round 3), so
    // a reply that comes later is never read, whatever it says.
    const lookup = httpErrorWithBody(failedEnvelope('CORRELATION_NOT_FOUND_ERROR', 'Unable to locate the requested correlation.'), 404);
    const fake = {
      async getDocumentProcessingResultByCorrelationId() {
        await new Promise((resolve) => setTimeout(resolve, 80));
        throw lookup;
      },
    };

    const error = await makeClient(fake as unknown as DocumentApi)
      .waitForProcessingResult(SAVED_CORRELATION_ID, {
        timeoutSeconds: 0.05,
        initialIntervalSeconds: 0.01,
        sleepFn: async () => undefined,
        random: () => 0.5,
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(GeminaTimeoutError);
  });

  for (const [helper, run] of Object.entries(waits)) {
    it(`regression (0.18.0): ${helper} ends at once on a GeminaProcessingError the poll itself throws`, async () => {
      // An injected DocumentApi (or middleware) that already classified the
      // poll's answer: the wait must not retry it into a later success.
      const thrown = new GeminaProcessingError(makeResult(ResponseStatus.Failed, SAVED_CORRELATION_ID));
      const success = makeResult(ResponseStatus.Success, SAVED_CORRELATION_ID);
      const { documents, polls } = acceptedThenPolls([thrown, success]);

      const error = await run(documents).catch((e: unknown) => e);

      expect(error).toBe(thrown);
      expect(polls).toHaveLength(1);
    });
  }
});

describe('polling a 200 result the result model cannot read', () => {
  // A known cross-SDK difference (CHANGELOG 0.19.0): in TypeScript the
  // generated reader's TypeError is a poll failure like any other, so it is
  // retried; Python, Java and PHP end the wait at once, C# retries too.
  const UNREADABLE = JSON.stringify({ status: 'in_process', errors: [], meta: {}, data: { extractions: 1 } });
  const SUCCESS = JSON.stringify({ status: 'success', errors: [], meta: { correlationId: SAVED_CORRELATION_ID }, data: null });

  const waitAgainst = (replies: ScriptedReply[]) =>
    withScriptedServer(replies, (baseUrl) =>
      new GeminaClient('test-api-key', baseUrl)
        .waitForProcessingResult(SAVED_CORRELATION_ID, { sleepFn: async () => undefined })
        .catch((e: unknown) => e),
    );

  it('guard: three in a row are polled, and the third reader TypeError is rethrown unchanged', async () => {
    const { outcome, requests } = await waitAgainst([{ status: 200, body: UNREADABLE }]);

    expect(outcome).toBeInstanceOf(TypeError);
    expect(outcome).not.toBeInstanceOf(GeminaError);
    expect((outcome as TypeError).message).toMatch(/map is not a function/);
    expect(requests).toHaveLength(3);
  });

  it('guard: one, then a success, returns the success', async () => {
    const { outcome, requests } = await waitAgainst([
      { status: 200, body: UNREADABLE },
      { status: 200, body: SUCCESS },
    ]);

    expect((outcome as DocumentProcessingResultOutDTO).status).toBe(ResponseStatus.Success);
    expect(requests).toHaveLength(2);
  });
});

describe('GeminaClient.processDocument — a 202 submit body without a readable result', () => {
  const routes: Array<[string, DocumentSource]> = [
    ['file', BLOB_SOURCE],
    ['URL', { url: 'https://files.example.test/invoice.pdf' }],
  ];
  const bodies: Array<[string, string]> = [
    ['not JSON', '<html>gateway</html>'],
    [
      'unreadable by the result model',
      JSON.stringify({ status: 'in_process', errors: [], meta: { correlationId: ACCEPTED_CORRELATION_ID }, data: { extractions: 1 } }),
    ],
  ];

  for (const [route, source] of routes) {
    for (const [kind, body] of bodies) {
      it(`new: ${route} route, a body ${kind}: the malformed-response error with 202 and the body, after one POST and no GET`, async () => {
        const { outcome, requests } = await withScriptedServer([{ status: 202, body }], (baseUrl) =>
          new GeminaClient('test-api-key', baseUrl)
            .processDocument(source, EXTRACTION_TYPES, { sleepFn: async () => undefined })
            .catch((e: unknown) => e),
        );

        const error = malformedError(outcome);
        expect([error.httpStatus, error.responseBody]).toEqual([202, body]);
        expect(requests.map((request) => request.method)).toEqual(['POST']);
      });
    }
  }
});

describe('GeminaClient.processDocument — a 2xx submit read with submitDocument\'s rules', () => {
  const routes: Array<[string, DocumentSource]> = [
    ['file', BLOB_SOURCE],
    ['URL', { url: 'https://files.example.test/invoice.pdf' }],
  ];
  const processAgainst = (source: DocumentSource, replies: ScriptedReply[]) =>
    withScriptedServer(replies, (baseUrl) =>
      new GeminaClient('test-api-key', baseUrl)
        .processDocument(source, EXTRACTION_TYPES, { sleepFn: async () => undefined })
        .catch((e: unknown) => e),
    );

  for (const [route, source] of routes) {
    it(`new: ${route} route, a 200 failed envelope is the processing error with the status and body, never polled`, async () => {
      const body = failedEnvelope('PROCESSING_ERROR', 'unreadable document');
      const { outcome, requests } = await processAgainst(source, [{ status: 200, body }]);

      const error = processingError(outcome);
      expect([error.httpStatus, error.responseBody]).toEqual([200, body]);
      expect(error.result.errors).toEqual([{ error_code: 'PROCESSING_ERROR', description: 'unreadable document' }]);
      expect(requests.map((request) => request.method)).toEqual(['POST']);
    });

    it(`new: ${route} route, a 200 failed body whose errors are strings is malformed, not the processing error`, async () => {
      const body = '{"status":"failed","data":null,"meta":{},"errors":["upstream unavailable"]}';
      const { outcome, requests } = await processAgainst(source, [{ status: 200, body }]);

      const error = malformedError(outcome);
      expect([error.httpStatus, error.responseBody]).toEqual([200, body]);
      expect(requests.map((request) => request.method)).toEqual(['POST']);
    });
  }

  it('guard: an accepted 202 is polled to the terminal result', async () => {
    const success = JSON.stringify({ status: 'success', data: null, errors: [], meta: { correlationId: ACCEPTED_CORRELATION_ID } });
    const { outcome, requests } = await processAgainst(BLOB_SOURCE, [
      { status: 202, body: ACCEPTED_BODY },
      { status: 200, body: success },
    ]);

    expect((outcome as DocumentProcessingResultOutDTO).status).toBe(ResponseStatus.Success);
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ['POST', '/api/v1/documents/requests'],
      ['GET', `/api/v1/documents/results/${ACCEPTED_CORRELATION_ID}`],
    ]);
  });
});

// ---------------------------------------------------------------------------
// An unknown processing status is not terminal (contract §2, 0.19.0)
// ---------------------------------------------------------------------------

describe('GeminaClient.processDocument — an unknown status', () => {
  const unknown = (correlationId: string | null) =>
    ({ ...makeResult(ResponseStatus.Pending, correlationId), status: 'queued_for_review' }) as unknown as DocumentProcessingResultOutDTO;

  it('guard: an unknown submit status with a correlation id is polled, and an unknown polled status keeps polling', async () => {
    const success = makeResult(ResponseStatus.Success);
    const { documents, calls } = makeFakeDocuments(unknown(CORRELATION_ID), [unknown(CORRELATION_ID), success]);

    const result = await makeClient(documents).processDocument(BLOB_SOURCE, EXTRACTION_TYPES, makeFakeSleep());

    expect(result).toBe(success);
    expect(calls.polls).toHaveLength(2);
  });

  it('guard: an unknown submit status without a correlation id is malformed', async () => {
    const { documents, calls } = makeFakeDocuments(unknown(null), [makeResult(ResponseStatus.Success)]);

    const error = await makeClient(documents)
      .processDocument(BLOB_SOURCE, EXTRACTION_TYPES, makeFakeSleep())
      .catch((e: unknown) => e);

    malformedError(error);
    expect(calls.polls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// A failed envelope the result model can't read, on the submit (0.19.0)
// ---------------------------------------------------------------------------

describe('a submit body the result model cannot read', () => {
  const UNREADABLE = '{"status":"failed","errors":[{}],"meta":null,"data":{"extractions":1}}';

  const submits = {
    processDocument: (baseUrl: string) =>
      new GeminaClient('test-api-key', baseUrl).processDocument(BLOB_SOURCE, EXTRACTION_TYPES),
    submitDocument: (baseUrl: string) =>
      new GeminaClient('test-api-key', baseUrl).submitDocument(BLOB_SOURCE, EXTRACTION_TYPES),
  };

  for (const [helper, submit] of Object.entries(submits)) {
    it.each([409, 200])(`new: ${helper} raises the malformed-response error for a %i, with the status, the body and the cause`, async (status) => {
      const { outcome, requests } = await withScriptedServer([{ status, body: UNREADABLE }], (baseUrl) =>
        submit(baseUrl).catch((e: unknown) => e),
      );

      const error = malformedError(outcome);
      expect(error.httpStatus).toBe(status);
      expect(error.responseBody).toBe(UNREADABLE);
      expect((error as GeminaError & { cause?: unknown }).cause).toBeInstanceOf(TypeError);
      expect(requests).toHaveLength(1);
    });
  }
});
