// Live smoke test for the BUILT package (run `npm run build` first):
//   GEMINA_BASE_URL=https://api.staging.gemina.co GEMINA_API_KEY=... node smoke/smoke.mjs
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { GeminaClient, VERSION } from '../dist/index.js';

const baseUrl = process.env.GEMINA_BASE_URL || 'https://api.gemina.co';
const apiKey = process.env.GEMINA_API_KEY;

// The backend's versioned invoice sample: checked in once at the repo root
// for the file scenarios, and served at SAMPLE_URL for the URL scenario.
const SAMPLE_FILE = new URL('../../../testdata/sample-invoice-1.png', import.meta.url);
const SAMPLE_SHA256 = 'bc4e5b26c350c31d2c1891964205b820e2131a9ed5ad44f28b2ef936953e1dc9';
const SAMPLE_URL = 'https://api.gemina.co/api/v1/users/tutorial-samples/invoice/2/sample-invoice-1.png';
const SAMPLE_CONTENT_TYPE = 'image/png';

if (!apiKey) {
  console.error('GEMINA_API_KEY environment variable is required');
  process.exit(1);
}

class SmokeFailure extends Error {}

function check(condition, message) {
  if (!condition) {
    throw new SmokeFailure(`FAIL: ${message}`);
  }
}

async function loadSample() {
  const bytes = await readFile(SAMPLE_FILE);
  const digest = createHash('sha256').update(bytes).digest('hex');
  check(digest === SAMPLE_SHA256, `${SAMPLE_FILE.pathname} sha256 is ${digest}, expected ${SAMPLE_SHA256}`);
  return new Blob([bytes], { type: SAMPLE_CONTENT_TYPE });
}

function checkContentType(result) {
  const contentType = result.meta?.contentType;
  check(contentType === SAMPLE_CONTENT_TYPE, `meta.contentType is ${contentType}, expected ${SAMPLE_CONTENT_TYPE}`);
}

// Every requested type must be named on the result: a terminal status alone
// would also pass if the server had kept only one of them.
function checkExtractionTypes(result, expected) {
  const got = (result.data?.extractions ?? []).map((extraction) => extraction.meta?.extractionType);
  for (const type of expected) {
    check(got.includes(type), `result has no ${type} extraction (got ${JSON.stringify(got)})`);
  }
}

// Add-on round trip: upload a document, then add a second extraction type to
// it with addExtractionsAndWait -- no re-upload -- on the same document.
async function addOnScenario(client) {
  console.log('add-on: uploading the sample invoice (ocr, praetorian) ...');
  const uploaded = await client.processDocument(await loadSample(), ['ocr'], { modelType: 'praetorian' });
  checkContentType(uploaded);
  const documentId = uploaded.meta?.documentId;
  check(documentId, 'upload result carried no documentId');
  console.log(`add-on: uploaded documentId=${documentId} status=${uploaded.status}`);

  console.log('add-on: addExtractionsAndWait([invoice_headers]) ...');
  const result = await client.addExtractionsAndWait(documentId, ['invoice_headers']);
  check(result.meta?.documentId === documentId, 'add-on result is for a different document');
  const n = result.data?.extractions?.length ?? 0;
  console.log(`add-on: terminal status=${result.status}, extractions on document=${n}`);
  check(n >= 2, 'expected at least 2 extractions after the add-on');
}

// One file, two extraction types: each must reach the server as its own value.
async function twoTypesScenario(client) {
  const types = ['invoice_headers', 'invoice_line_items'];
  console.log(`two-types: uploading the sample invoice (${types.join(', ')}) ...`);
  // A copy, so the check below always tests both requested types.
  const result = await client.processDocument(await loadSample(), [...types]);
  console.log(`two-types: documentId=${result.meta?.documentId} status=${result.status}`);
  checkContentType(result);
  checkExtractionTypes(result, types);
}

async function urlUploadScenario(client) {
  console.log(`url-upload: submitting ${SAMPLE_URL} (invoice_headers) ...`);
  const result = await client.processDocument({ url: SAMPLE_URL }, ['invoice_headers']);
  console.log(`url-upload: documentId=${result.meta?.documentId} status=${result.status}`);
  checkContentType(result);
  checkExtractionTypes(result, ['invoice_headers']);
}

// Opt-in, paid scenarios: each UPLOADS a document and spends credits, so it
// must never run against production by accident. Enable them explicitly
// against a staging key that has credits (set a flag to 1; tools/smoke.py lists them).
const SCENARIOS = [
  ['GEMINA_SMOKE_ADD_ON', 'add-on', addOnScenario],
  ['GEMINA_SMOKE_TWO_TYPES', 'two-types', twoTypesScenario],
  ['GEMINA_SMOKE_URL_UPLOAD', 'url-upload', urlUploadScenario],
];

console.log(`@gemina/sdk ${VERSION} smoke test against ${baseUrl}`);

try {
  const client = new GeminaClient(apiKey, baseUrl);
  const status = await client.retrieval.retrievalStatus();
  console.log('retrievalStatus() ->', JSON.stringify(status, null, 2));
  console.log('indexedDocuments:', status.indexedDocuments);
  check(typeof status.indexedDocuments === 'number', 'indexedDocuments is not a number');
  const history = await client.chat.listChatSessions({ limit: 2 });
  console.log('listChatSessions() -> count:', history.count, 'sessions:', history.sessions.length);
  check(typeof history.count === 'number', 'chat history count is not a number');

  for (const [flag, name, scenario] of SCENARIOS) {
    if (process.env[flag] === '1') {
      await scenario(client);
      console.log(`scenario ${name}: OK`);
    }
  }

  console.log('OK');
} catch (error) {
  if (error instanceof SmokeFailure) {
    console.error(error.message);
    process.exit(1);
  }
  console.error('Smoke test failed:', error);
  if (error && typeof error === 'object' && 'response' in error && error.response) {
    try {
      console.error('Response body:', await error.response.text());
    } catch {
      // ignore secondary failures while reporting
    }
  }
  process.exit(1);
}
