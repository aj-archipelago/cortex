// Runs in an isolated Node --expose-gc process; no providers or databases.
// Optional source URL allows the same probe to measure an unchanged baseline.
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { setImmediate as immediate } from 'node:timers/promises';

const [mode = 'async', countArg = '2000', sourceURL] = process.argv.slice(2);
const base = sourceURL ? new URL(sourceURL) : new URL('../../', import.meta.url);
const { default: logger } = await import(new URL('lib/logger.js', base));
logger.silent = true;
const { PathwayResolver } = await import(new URL('server/pathwayResolver.js', base));
const { requestState, getRequestStateStats, retainRequest } = await import(new URL('server/requestState.js', base));
const { mockConfig, mockModelEndpoints } = await import(new URL('tests/helpers/mocks.js', base));
const { default: CortexRequest } = await import(new URL('lib/cortexRequest.js', base));
const { axios, executeRequest } = await import(new URL('lib/requestExecutor.js', base));
const { cancelLocalRequest } = await import(new URL('server/requestCancellation.js', base));
const count = Number(countArg);
let refs = [];
const samples = [];
let releaseRoot = mode === 'provider-root' ? retainRequest('long-running-root') : null;
const originalPost = axios.post;
axios.post = async (_url, data, options) => {
    refs.push(new WeakRef(data), new WeakRef(options.signal));
    return { status: 200, data: options.responseType === 'stream' ? Readable.from(['done']) : 'done' };
};
const endpoint = { name: 'retention', url: 'https://example.test/unused', data: {}, params: {}, headers: {},
    limiter: { schedule: (_options, task) => task() } };
const model = { name: 'retention', supportsStreaming: true, endpoints: [endpoint] };

async function measure(completed) {
    // Drain stream close, promise, and timer turns before checking reachability.
    for (let turn = 0; turn < 4; turn++) { await immediate(); global.gc(); }
    samples.push({ completed, heldRoot: Boolean(releaseRoot), heapUsed: process.memoryUsage().heapUsed,
        ...(getRequestStateStats ? getRequestStateStats() : { requestEntries: Object.keys(requestState).length }),
        reachableObjects: refs.filter(ref => ref.deref()).length });
    refs = [];
}

async function run(i) {
    const text = randomBytes(32 * 1024).toString('hex');
    const provider = mode.startsWith('provider') || (mode === 'soak' && i % 4 === 0);
    if (provider) {
        const stream = (mode === 'soak' && i % 8 === 0) || (mode === 'provider-root' && i % 2 === 0);
        const req = new CortexRequest({ data: { text, stream }, stream, model,
            pathwayResolver: { requestId: `provider-${i}`, rootRequestId: releaseRoot ? 'long-running-root' : undefined, model, pathway: {
                name: 'retention', timeout: 2, enableDuplicateRequests: false, requestLoggingDisabled: true,
            } } });
        const response = await executeRequest(req);
        if (stream) for await (const chunk of response.data) { /* consume fully */ }
        return;
    }
    const args = { async: true, text };
    const r = new PathwayResolver({ config: mockConfig, endpoints: mockModelEndpoints, args,
        pathway: { name: 'retention', model: 'testModel', prompt: [], timeout: 2, executePathway: async () => {
            if (i % 3 === 0) throw new Error('synthetic failure');
            if (i % 3 === 1) return mode === 'soak' ? text : 'done';
            return null;
        } } });
    refs.push(new WeakRef(args), new WeakRef(r));
    await r.resolve(args);
    if (mode === 'soak' && i % 17 === 0) cancelLocalRequest(r.requestId);
    else await requestState[r.requestId].resolver(args);
}

const started = Date.now();
await measure(0);
const batchSize = mode === 'soak' ? 2000 : Math.min(count, 500);
for (let from = 0; from < count; from += batchSize) {
    for (let i = from; i < Math.min(from + batchSize, count); i += 20) {
        await Promise.all(Array.from({ length: Math.min(20, count - i, from + batchSize - i) }, (_, n) => run(i + n)));
    }
    await measure(Math.min(from + batchSize, count));
}
if (releaseRoot) { releaseRoot(); releaseRoot = null; await measure(count); }
axios.post = originalPost;
console.log('RETENTION_RESULT=' + JSON.stringify({ runtime: process.version, mode, count,
    elapsedMs: Date.now() - started, samples }));
process.exit(0);
