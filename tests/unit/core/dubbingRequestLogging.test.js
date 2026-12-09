import test from 'ava';
import { axios, executeRequest } from '../../../lib/requestExecutor.js';
import { requestState } from '../../../server/requestState.js';
import { buildPriorityMediaInput } from '../../../server/plugins/replicatePriorityMedia.js';

test.serial('traced dubbing reaches HTTP once with unchanged input and returns the provider response', async t => {
    const previousTrace = process.env.CORTEX_LATENCY_TRACE;
    const previousPost = axios.post;
    process.env.CORTEX_LATENCY_TRACE = 'true';
    const requestId = 'dubbing-request-logging';
    const url = 'https://api.replicate.com/v1/models/elevenlabs/dubbing/predictions';
    const data = { input: buildPriorityMediaInput('replicate-elevenlabs-dubbing', '', {
        inputVideos: ['https://example.com/source.mp4'], sourceLanguage: 'ar', targetLanguage: 'en',
    }) };
    const original = JSON.stringify(data);
    const response = { status: 'starting', id: 'test-prediction' };
    let calls = 0;
    axios.post = async (outgoingUrl, outgoingData) => {
        calls++;
        t.is(outgoingUrl, url);
        t.is(outgoingData, data);
        t.is(JSON.stringify(outgoingData), original);
        return { status: 201, data: response };
    };
    try {
        const endpoint = { name: 'test', limiter: { schedule: (_options, work) => work() } };
        const result = await executeRequest({
            requestId, method: 'POST', url, data, params: {}, headers: {}, cache: false,
            selectedEndpoint: endpoint,
            model: { name: 'replicate-elevenlabs-dubbing', type: 'REPLICATE', endpoints: [endpoint] },
            pathway: { name: 'media_replicate', timeout: 30, enableDuplicateRequests: false },
            executionPolicy: { maxAttempts: 1 },
        });
        t.is(calls, 1);
        t.deepEqual(result.data, response);
        t.is(JSON.stringify(data), original);
    } finally {
        axios.post = previousPost;
        delete requestState[requestId];
        if (previousTrace === undefined) delete process.env.CORTEX_LATENCY_TRACE;
        else process.env.CORTEX_LATENCY_TRACE = previousTrace;
    }
});
