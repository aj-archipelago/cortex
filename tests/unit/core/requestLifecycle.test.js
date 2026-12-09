import test from 'ava';
import { PassThrough, Readable } from 'node:stream';
import { setImmediate as immediate } from 'node:timers/promises';
import { requestState, retainRequest, registerAbortRequest, deferRequest, startRequest,
    prunePendingRequests, getRequestStateStats } from '../../../server/requestState.js';
import { cancelLocalRequest, bindRequestAdmission, armRequestDeadline } from '../../../server/requestCancellation.js';
import { assistantExecutionUser } from '../../../lib/assistantExecution.js';
import { PathwayResolver } from '../../../server/pathwayResolver.js';
import { mockConfig, mockModelEndpoints } from '../../helpers/mocks.js';
import CortexRequest from '../../../lib/cortexRequest.js';
import { axios, executeRequest } from '../../../lib/requestExecutor.js';
import { rootResolver } from '../../../server/resolver.js';
import { modelEndpoints } from '../../../lib/requestExecutor.js';
import { fireStreamResolver } from '../../../server/rest/restUtils.js';

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function resolver(args = {}, overrides = {}) {
    return new PathwayResolver({ config: mockConfig, endpoints: { ...mockModelEndpoints,
        vision: { ...mockModelEndpoints.testModel, name: 'vision', type: 'OPENAI-VISION' } }, args,
        pathway: { name: 'lifecycle_fixture', model: 'testModel', prompt: [], timeout: 1,
            executePathway: async () => 'done', ...overrides } });
}

test.afterEach.always(t => {
    t.deepEqual(Object.keys(requestState), [], 'all execution state retired without test cleanup');
});

test.serial('owners preserve root cancellation until the last concurrent child settles', t => {
    const root = retainRequest('root');
    const a = retainRequest('a', 'root');
    const b = retainRequest('b', 'root');
    root();
    t.true(cancelLocalRequest('root'));
    a(); a();
    t.true(requestState.root.canceled);
    t.truthy(requestState.b);
    b();
});

test.serial('settled abort hooks are removed independently and one throwing hook cannot block siblings', t => {
    const owner = retainRequest('siblings');
    let settled = 0, active = 0;
    const finish = registerAbortRequest('siblings', () => settled++);
    const bad = registerAbortRequest('siblings', () => { throw new Error('abort failure'); });
    const good = registerAbortRequest('siblings', () => active++);
    finish(); finish();
    cancelLocalRequest('siblings');
    t.is(settled, 0);
    t.is(active, 1);
    bad(); good();
    t.is(requestState.siblings.abortRequest, undefined);
    owner();
});

test.serial('late registration on a canceled owner aborts immediately and still disposes', t => {
    const owner = retainRequest('late');
    cancelLocalRequest('late');
    let calls = 0;
    const dispose = registerAbortRequest('late', () => calls++);
    t.is(calls, 1);
    dispose(); owner();
});

test.serial('never-subscribed registrations expire but started requests do not', t => {
    deferRequest('abandoned', 'root', 10);
    deferRequest('running', 'root', 10);
    const owner = retainRequest('running', 'root');
    startRequest('running');
    prunePendingRequests(Date.now() + 100);
    t.is(requestState.abandoned, undefined);
    t.truthy(requestState.running);
    t.truthy(requestState.root);
    owner();
});

test.serial('cancel before subscription drops registration and its parent ownership', async t => {
    const r = resolver({ async: true });
    await r.resolve(r.args);
    t.true(cancelLocalRequest(r.requestId));
    t.is(requestState[r.requestId], undefined);
});

test.serial('root cancellation discards children which never subscribed', t => {
    const root = retainRequest('root');
    deferRequest('pending-child', 'root');
    cancelLocalRequest('root');
    t.is(requestState['pending-child'], undefined);
    root();
});

test.serial('HTTP cancellation before async registration cannot leave an abandoned resolver', async t => {
    const r = resolver({ async: true });
    const owner = retainRequest(r.requestId);
    cancelLocalRequest(r.requestId);
    await t.throwsAsync(r.resolve(r.args), { message: 'Request canceled' });
    owner();
});

test.serial('REST stream startup tolerates retired registrations and does not start twice', t => {
    t.notThrows(() => fireStreamResolver('retired'));
    const owner = retainRequest('rest-start');
    let starts = 0;
    requestState['rest-start'].resolver = () => starts++;
    fireStreamResolver('rest-start');
    fireStreamResolver('rest-start');
    t.is(starts, 1);
    owner();
});

test.serial('last owner releases admissions even without a terminal event', async t => {
    const owner = retainRequest('admission');
    let releases = 0;
    bindRequestAdmission('admission', async () => releases++, 1000);
    owner();
    await immediate();
    t.is(releases, 1);
});

test.serial('retirement clears deadline timers after completion and pending cancellation or expiry', t => {
    for (const mode of ['complete', 'cancel', 'expire']) {
        if (mode === 'complete') {
            const release = retainRequest(mode);
            armRequestDeadline(mode, Date.now() + 3600000);
            const state = requestState[mode];
            const timer = state.deadlineTimer;
            release();
            t.is(state.deadlineTimer, undefined);
            t.true(timer._destroyed);
        } else {
            deferRequest(mode, undefined, 10);
            armRequestDeadline(mode, Date.now() + 3600000);
            const state = requestState[mode];
            const timer = state.deadlineTimer;
            if (mode === 'cancel') cancelLocalRequest(mode);
            else prunePendingRequests(Date.now() + 100);
            t.is(state.deadlineTimer, undefined);
            t.true(timer._destroyed);
        }
    }
});

test.serial('root GraphQL invalid and expired deadlines release ownership without dispatch', async t => {
    modelEndpoints.testModel = mockModelEndpoints.testModel;
    try {
        for (const deadline of ['invalid', Date.now() - 1]) {
            const context = { config: mockConfig,
                req: { headers: { 'x-cortex-deadline': String(deadline) } },
                pathway: { name: 'custom', model: 'testModel', prompt: [], timeout: 1,
                    resolver: () => t.fail('rejected deadline dispatched') } };
            await t.throwsAsync(rootResolver(null, {}, context), { message: /deadline/ });
            t.is(requestState[context.pathwayResolver.requestId], undefined);
        }
    } finally { delete modelEndpoints.testModel; }
});

test.serial('root GraphQL execution keeps authenticated assistant identity across async boundaries', async t => {
    modelEndpoints.testModel = mockModelEndpoints.testModel;
    try {
        const context = { config: mockConfig, pathway: {
            name: 'sys_assistant_artifact', model: 'testModel', prompt: [], timeout: 1,
            resolver: async () => { await immediate(); return assistantExecutionUser(); },
        } };
        const result = await rootResolver(null, { userId: 'fixture-user' }, context);
        t.is(result.result, 'fixture-user');
        t.is(assistantExecutionUser(), null);
    } finally { delete modelEndpoints.testModel; }
});

for (const mode of ['success', 'empty', 'error']) {
    for (const async of [false, true]) {
        test.serial(`${async ? 'async' : 'sync'} ${mode} retires its resolver and arguments`, async t => {
            const r = resolver({ async, text: 'input' }, { executePathway: async () => {
                if (mode === 'error') throw new Error('failure');
                return mode === 'empty' ? null : 'result';
            } });
            const run = async () => {
                const result = await r.resolve(r.args);
                return async ? requestState[result].resolver(r.args) : result;
            };
            if (mode === 'error' && !async) await t.throwsAsync(run, { message: 'failure' });
            else t.is(await run(), mode === 'success' ? 'result' : mode === 'empty' && !async ? null : undefined);
            t.is(requestState[r.requestId], undefined);
        });
    }
}

test.serial('deadline preserves cancellation state until the underlying execution settles', async t => {
    const work = deferred();
    const r = resolver({ async: true }, { timeout: 0.01, executePathway: () => work.promise });
    await r.resolve(r.args);
    await requestState[r.requestId].resolver(r.args);
    t.true(requestState[r.requestId].canceled);
    work.resolve('late result');
    await immediate();
    t.is(requestState[r.requestId], undefined);
});

test.serial('root GraphQL custom resolvers retire state on success and synchronous throw', async t => {
    modelEndpoints.testModel = mockModelEndpoints.testModel;
    try {
        for (const failure of [false, true]) {
            const context = { config: mockConfig, pathway: {
                name: 'custom', model: 'testModel', prompt: [], timeout: 1,
                resolver: () => { if (failure) throw new Error('custom failure'); return 'custom result'; },
            } };
            const result = await rootResolver(null, {}, context);
            t.is(result.result, failure ? 'custom failure' : 'custom result');
            t.is(requestState[context.pathwayResolver.requestId], undefined);
        }
    } finally { delete modelEndpoints.testModel; }
});

test.serial('streamed tool continuations keep resolver state after initial execution and across handoff', async t => {
    const first = deferred(), second = deferred();
    let next;
    const r = resolver({ stream: true }, {
        model: 'vision',
        toolCallback: async (args, message, r) => {
            await (message === 'first' ? first.promise : second.promise);
            t.truthy(requestState[r.requestId]?.pathwayResolver);
            if (message === 'first') next = r.pathway.toolCallback(args, 'second', r);
        },
    });
    const id = await r.resolve(r.args);
    const running = retainRequest(id);
    startRequest(id);
    const pluginCallback = r.modelExecutor.plugin.pathwayToolCallback;
    t.is(pluginCallback, r.pathway.toolCallback);
    const callback = pluginCallback(r.args, 'first', r);
    running();
    first.resolve();
    await callback;
    t.truthy(requestState[id]);
    cancelLocalRequest(id);
    t.true(r.isCanceled());
    second.resolve();
    await next;
});

test.serial('rejected tool continuation releases ownership', async t => {
    const r = resolver({}, { toolCallback: async () => { throw new Error('tool failure'); } });
    await t.throwsAsync(r.pathway.toolCallback({}, {}, r), { message: 'tool failure' });
});

test.serial('real SSE tool dispatch keeps the root alive after its first stream ends', async t => {
    const gate = deferred();
    let callback;
    const r = resolver({ stream: true }, {
        model: 'vision',
        toolCallback: async (_args, message, current) => {
            t.is(message.tool_calls[0].function.name, 'FixtureTool');
            await gate.promise;
            t.is(requestState[current.requestId].pathwayResolver, current);
            current.publishNestedRequestProgress({ requestId: current.requestId, progress: 1, data: 'continued answer' });
        },
        executePathway: async ({ resolver: current }) => {
            const plugin = current.modelExecutor.plugin;
            plugin.requestId = current.requestId;
            const invoke = plugin.pathwayToolCallback;
            plugin.pathwayToolCallback = (...args) => (callback = invoke(...args));
            return Readable.from([
                'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call","type":"function","function":{"name":"FixtureTool","arguments":"{}"}}]}}]}\n\n',
                'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n',
                'data: [DONE]\n\n',
            ]);
        },
    });
    await r.resolve(r.args);
    await requestState[r.requestId].resolver(r.args);
    t.truthy(callback);
    t.truthy(requestState[r.requestId]);
    gate.resolve();
    await callback;
});

for (const mode of ['terminal', 'error', 'close', 'parser-error', 'already-closed']) {
    test.serial(`stream ${mode} retires state and removes resolver listeners`, async t => {
        const stream = new PassThrough();
        const r = resolver({ stream: true }, { executePathway: async () => stream });
        r.modelExecutor.plugin.processStreamEvent = () => {
            if (mode === 'parser-error') throw new Error('bad parser');
            return { progress: 1, data: 'done', requestId: r.requestId };
        };
        const id = await r.resolve(r.args);
        if (mode === 'already-closed') { stream.destroy(); await immediate(); }
        const result = requestState[id].resolver(r.args);
        await immediate();
        if (mode === 'error') stream.destroy(new Error('wire failure'));
        else if (mode === 'close') stream.destroy();
        else if (mode !== 'already-closed') stream.write('data: {}\n\n');
        await result;
        await immediate();
        for (const event of ['data', 'end', 'error', 'close']) t.is(stream.listenerCount(event), 0);
        t.is(requestState[id], undefined);
    });
}

test.serial('mid-stream cancellation does not emit a false success completion event', async t => {
    const stream = new PassThrough();
    const published = [];
    const r = resolver({ stream: true }, { executePathway: async () => stream });
    const origPublish = r.publishNestedRequestProgress.bind(r);
    r.publishNestedRequestProgress = (payload) => {
        published.push(payload);
        return origPublish(payload);
    };
    r.modelExecutor.plugin.processStreamEvent = () => ({
        progress: 0.5,
        data: JSON.stringify({ choices: [{ delta: { content: 'partial' } }] }),
        requestId: r.requestId,
    });
    const id = await r.resolve(r.args);
    const result = requestState[id].resolver(r.args);
    await immediate();
    stream.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    await immediate();
    cancelLocalRequest(id, requestState, { reason: 'timeout', message: 'Timed out' });
    stream.destroy();
    await result;
    await immediate();
    t.false(published.some(e => e.progress === 1));
    t.is(requestState[id], undefined);
});

function provider(id, { stream = false, duplicates = false, rootRequestId } = {}) {
    const endpoint = { name: 'mock', url: 'https://example.test/unused', data: {}, params: {}, headers: {},
        limiter: { schedule: (_options, task) => task() } };
    const model = { name: 'mock', supportsStreaming: true, endpoints: [endpoint] };
    return new CortexRequest({ data: { text: 'payload', stream }, stream, model,
        pathwayResolver: { requestId: id, rootRequestId, model, pathway: {
            name: 'fixture', timeout: 1, enableDuplicateRequests: duplicates,
            maxDuplicateRequests: 3, duplicateRequestAfter: 60, requestLoggingDisabled: true,
        } } });
}

for (const mode of ['success', 'failure', 'cancel', 'duplicates']) {
    test.serial(`non-streaming ${mode} drops all provider hooks`, async t => {
        const original = axios.post;
        const started = deferred();
        let calls = 0;
        axios.post = async (_url, _data, options) => {
            calls++;
            started.resolve();
            if (mode === 'failure') throw Object.assign(new Error('bad request'), { response: { status: 400, data: {} } });
            if (mode === 'cancel') return new Promise((_yes, no) => options.signal.addEventListener('abort', () =>
                no(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED', name: 'CanceledError' })), { once: true }));
            return { status: 200, data: 'answer' };
        };
        try {
            const result = executeRequest(provider(mode, { rootRequestId: 'provider-root', duplicates: mode === 'duplicates' }));
            const checked = (mode === 'failure' || mode === 'cancel') ? result.then(
                () => t.fail('provider call should reject'),
                error => t.is(mode === 'cancel' ? error.code : error.message, mode === 'cancel' ? 'ERR_CANCELED' : 'bad request'),
            ) : result;
            await started.promise;
            if (mode === 'cancel') cancelLocalRequest('provider-root');
            await checked;
            t.is(calls, 1);
            t.is(getRequestStateStats().abortHooks, 0);
        } finally { axios.post = original; }
    });
}

for (const mode of ['end', 'error', 'close']) {
    test.serial(`provider stream keeps hooks through headers and drops them on ${mode}`, async t => {
        const original = axios.post;
        const stream = new PassThrough();
        let signal;
        axios.post = async (_url, _data, options) => { signal = options.signal; return { status: 200, data: stream }; };
        try {
            await executeRequest(provider('stream', { stream: true, rootRequestId: 'stream-root' }));
            t.false(signal.aborted);
            t.is(getRequestStateStats().abortHooks, 2);
            if (mode === 'end') { stream.resume(); stream.end('done'); }
            if (mode === 'error') stream.destroy(new Error('wire error'));
            if (mode === 'close') stream.destroy();
            await immediate();
            t.is(getRequestStateStats().abortHooks, 0);
        } finally { axios.post = original; }
    });
}

test.serial('streaming retry releases the failed attempt and consumes the successful stream', async t => {
    const original = axios.post;
    let calls = 0;
    axios.post = async () => {
        if (++calls === 1) throw Object.assign(new Error('busy'), { response: {
            status: 429, headers: { 'retry-after': '0' }, data: {},
        } });
        return { status: 200, data: Readable.from(['answer']) };
    };
    try {
        const req = provider('retry', { stream: true });
        req.executionPolicy = { maxAttempts: 2, retryStatuses: [429] };
        const response = await executeRequest(req);
        let result = '';
        for await (const chunk of response.data) result += chunk;
        await immediate();
        t.is(result, 'answer');
        t.is(calls, 2);
    } finally { axios.post = original; }
});

test.serial('cancellation while queued in the limiter prevents dispatch and releases hooks', async t => {
    const original = axios.post;
    const gate = deferred();
    let calls = 0;
    axios.post = async () => { calls++; return { status: 200, data: Readable.from(['unexpected']) }; };
    try {
        const req = provider('queued', { stream: true });
        req.selectedEndpoint.limiter.schedule = async (_options, task) => { await gate.promise; return task(); };
        const result = executeRequest(req).then(() => t.fail('canceled dispatch succeeded'), error => t.is(error.name, 'AbortError'));
        await immediate();
        cancelLocalRequest('queued');
        gate.resolve();
        await result;
        t.is(calls, 0);
    } finally { axios.post = original; }
});

test.serial('a completed sibling does not remove the shared parent cancellation hook', async t => {
    const original = axios.post;
    const started = deferred();
    axios.post = async (_url, data, options) => {
        if (data.text === 'fast') return { status: 200, data: 'fast answer' };
        started.resolve();
        return new Promise((_yes, no) => options.signal.addEventListener('abort', () =>
            no(Object.assign(new Error('canceled'), { name: 'CanceledError', code: 'ERR_CANCELED' })), { once: true }));
    };
    try {
        const slow = provider('slow', { rootRequestId: 'siblings-root' });
        const slowResult = executeRequest(slow).then(() => t.fail('slow should cancel'), error => t.is(error.code, 'ERR_CANCELED'));
        await started.promise;
        const fast = provider('fast', { rootRequestId: 'siblings-root' });
        fast.data.text = 'fast';
        t.is((await executeRequest(fast)).data, 'fast answer');
        t.is(requestState.fast, undefined);
        t.is(requestState['siblings-root'].abortCallbacks.size, 1);
        cancelLocalRequest('siblings-root');
        await slowResult;
    } finally { axios.post = original; }
});

test.serial('concurrent request batches release provider hooks after mixed completion and root cancellation', async t => {
    const original = axios.post;
    try {
        for (let batch = 0; batch < 5; batch++) {
            const gate = deferred();
            const root = `batch-${batch}`;
            const releaseRoot = retainRequest(root);
            axios.post = async (_url, _data, options) => {
                await gate.promise;
                options.signal.throwIfAborted();
                return { status: 200, data: 'complete' };
            };
            const results = Array.from({ length: 40 }, (_, index) =>
                executeRequest(provider(`${root}-${index}`, { rootRequestId: index % 2 ? root : undefined }))
                    .then(() => 'complete', () => 'canceled'));
            await immediate();
            cancelLocalRequest(root);
            gate.resolve();
            const outcomes = await Promise.all(results);
            t.is(outcomes.filter(value => value === 'complete').length, 20);
            t.is(outcomes.filter(value => value === 'canceled').length, 20);
            releaseRoot();
            t.deepEqual(getRequestStateStats(), { requestEntries: 0, requestOwners: 0, pendingRequests: 0, abortHooks: 0 });
        }
    } finally { axios.post = original; }
});
