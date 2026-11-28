import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  Configuration,
  DocumentApi,
  GeminaClient,
  GeminaError,
  GeminaProcessingError,
  GeminaTimeoutError,
  ResponseError,
  ResponseStatus,
  type DocumentProcessingResultOutDTO,
  type DocumentSource,
  type GeminaClientOptions,
  type InitOverrideFunction,
  type ProcessDocumentOptions,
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
    // timeout 7s: waits 2 (total 2) and 3 (total 5) fit; 4.5 would cross -> throw.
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

describe('GeminaClient.processDocument — real wire capture', () => {
  // No mocked DocumentApi here: the request travels through the generated
  // client, real FormData and real fetch into a local node:http server, and
  // the assertions read the raw body — the level at which both the
  // "filename=blob, octet-stream" bug and the joined extraction_types bug
  // were originally observed.
  interface CapturedRequest {
    headers: IncomingHttpHeaders;
    raw: string;
  }

  interface MultipartPart {
    name: string;
    filename: string | undefined;
    type: string | undefined;
    value: string;
  }

  async function captureRequest(
    source: DocumentSource,
    extractionTypes: UploadExtractionTypeEnum[],
    options: ProcessDocumentOptions = {},
    clientOptions: (baseUrl: string) => GeminaClientOptions = () => ({}),
  ): Promise<CapturedRequest> {
    let captured: CapturedRequest | undefined;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        // latin1 maps every byte to one char, so binary file bytes survive.
        captured = { headers: req.headers, raw: Buffer.concat(chunks).toString('latin1') };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // Terminal success -> processDocument returns without polling.
        res.end(
          JSON.stringify({ status: 'success', data: null, meta: { correlationId: 'corr-wire' } }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      const client = new GeminaClient('test-api-key', baseUrl, clientOptions(baseUrl));
      await client.processDocument(source, extractionTypes, options);
    } finally {
      // Node 18's close() waits out idle keep-alive sockets (~5s) — it only
      // started closing them itself in Node 19 — which collides with the test
      // timeout. closeAllConnections() exists since 18.2.
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (captured === undefined) {
      throw new Error('no request reached the capture server');
    }
    return captured;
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

  /** The text value of every part with this name, in wire order. */
  const valuesOf = (parts: MultipartPart[], name: string) =>
    parts.filter((part) => part.name === name).map((part) => part.value);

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

  it('regression: an injected DocumentApi that changes the types sends its own types, one part each', async () => {
    class OcrOnlyDocumentApi extends DocumentApi {
      override createDocumentProcessingRequest(
        params: Parameters<DocumentApi['createDocumentProcessingRequest']>[0],
        initOverrides?: Parameters<DocumentApi['createDocumentProcessingRequest']>[1],
      ) {
        return super.createDocumentProcessingRequest(
          { ...params, extractionTypes: ['ocr', 'invoice_headers'] },
          initOverrides,
        );
      }
    }
    const request = await captureRequest(BLOB_SOURCE, ['invoice_line_items'], {}, (baseUrl) => ({
      apis: { documents: new OcrOnlyDocumentApi(new Configuration({ basePath: baseUrl, apiKey: 'injected-key' })) },
    }));
    expect(valuesOf(parseMultipart(request), 'extraction_types')).toEqual(['ocr', 'invoice_headers']);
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
   * override on it, and returns the body the override produced.
   */
  async function bodyAfterOverride(
    body: unknown,
    extractionTypes: UploadExtractionTypeEnum[],
  ): Promise<unknown> {
    let overridden: unknown;
    const documents = {
      async createDocumentProcessingRequest(
        params: { extractionTypes: string[] },
        initOverrides: InitOverrideFunction,
      ) {
        (body as { append?: (name: string, value: string) => void }).append?.(
          'extraction_types',
          params.extractionTypes.join(','),
        );
        const init = await initOverrides({
          init: { method: 'POST', headers: {}, body },
          context: { path: '/api/v1/documents/requests', method: 'POST', headers: {}, body },
        });
        overridden = init.body;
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

  it('regression: a FormData from another realm still uploads a single type', async () => {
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

    // waits (jitter 1.0): 2 + 3 fit in 7s; the third wait (4.5) crosses -> timeout.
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
