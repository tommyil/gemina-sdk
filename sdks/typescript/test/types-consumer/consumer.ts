// An ESM consumer of the published package, by name: its `import` condition
// (dist/index.d.ts). Compiled by check.mjs in a temp project that installs
// the packed tarball; see the tsconfig files beside it.
import {
  GeminaClient,
  GeminaError,
  GeminaTimeoutError,
  ResponseError,
  type Configuration,
  type ConfigurationParameters,
  type DocumentProcessingResultOutDTO,
  type FetchAPI,
  type QueryMetaDTO,
} from '@gemina/sdk';

const fetchApi: FetchAPI = (input, init) => fetch(input, init);
const parameters: ConfigurationParameters = { basePath: 'https://api.example.test', fetchApi, credentials: 'include' };
const client = new GeminaClient('key', 'https://api.example.test', { fetchApi });
const configuration: Configuration = client.configuration;

export async function run(): Promise<DocumentProcessingResultOutDTO | QueryMetaDTO | string | undefined> {
  try {
    await client.waitForIndexingReady('inv-42', { endUserId: 'user-7' });
    return await client.processDocument(new Blob(['%PDF']), ['invoice_headers'], { timeoutSeconds: 5 });
  } catch (error) {
    if (error instanceof GeminaTimeoutError) return error.correlationId;
    if (error instanceof GeminaError) return error.responseBody;
    if (error instanceof ResponseError) return String(error.response.status);
    return configuration.credentials ?? parameters.credentials;
  }
}
