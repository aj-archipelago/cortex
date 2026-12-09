import test from 'ava';
import sinon from 'sinon';
import { axios, executeRequest } from '../../../lib/requestExecutor.js';

test.serial('HTTP daily and minute quota failures escape the six-attempt executor after one request', async t => {
    for (const message of ['Queries per day quota exceeded', 'Queries per minute per user quota exceeded']) {
        const get = sinon.stub(axios, 'get').rejects({ response: {
            status: 429, statusText: 'Too Many Requests', data: { error: { message } },
        } });
        try {
            const endpoint = { name: 'test', limiter: { schedule: async (options, work) => work() } };
            const request = {
                requestId: 'quota-retry-test', method: 'GET', url: 'https://example.test/search',
                data: [], params: { q: 'test' }, headers: {}, cache: false, selectedEndpoint: endpoint,
                model: { name: 'google-cse', type: 'GOOGLE-CSE', endpoints: [endpoint] },
                pathway: { name: 'google_cse', timeout: 30, enableDuplicateRequests: false },
                executionPolicy: { maxAttempts: 6, retryStatuses: [429], timeoutMs: 1000 },
                initRequest: () => t.fail('Quota requests must not be reinitialized for retry'),
            };
            await t.throwsAsync(executeRequest(request), { message });
            t.true(get.calledOnce);
        } finally { get.restore(); }
    }
});
