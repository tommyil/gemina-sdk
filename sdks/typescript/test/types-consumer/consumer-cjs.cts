// A consumer of the published CommonJS types (dist/index.d.cts).
import sdk = require('../../dist/index.cjs');

const client = new sdk.GeminaClient('key');
export const credentials: sdk.Configuration['credentials'] = client.configuration.credentials;
export const fetchApi: sdk.FetchAPI | undefined = client.configuration.fetchApi;
export const wait: Promise<sdk.QueryMetaDTO> = client.waitForIndexingReady('inv-42', { endUserId: 'user-7' });
