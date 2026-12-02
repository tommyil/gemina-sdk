// A CommonJS consumer of the published package, by name: its `require`
// condition (dist/index.d.cts). Compiled by check.mjs, like consumer.ts.
import sdk = require('@gemina/sdk');

const client = new sdk.GeminaClient('key');
export const credentials: sdk.Configuration['credentials'] = client.configuration.credentials;
export const fetchApi: sdk.FetchAPI | undefined = client.configuration.fetchApi;
export const wait: Promise<sdk.QueryMetaDTO> = client.waitForIndexingReady('inv-42', { endUserId: 'user-7' });
