import test from 'ava';
import http from 'node:http';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate as turn } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import express from 'express';
import { config } from '../../../config.js';
import logger from '../../../lib/logger.js';
import tokenUsageStore from '../../../lib/TokenUsageStore.js';
import { weeklyCostLimits, createWeeklyCostMiddleware } from '../../../server/rest/weeklyCostMiddleware.js';
import { createNativeUsageObserver } from '../../../server/rest/nativeUsageObserver.js';

config.set('storageConnectionString', '');
config.set('enableCache', false);
config.set('gcpAuthTokenHelper', { getAccessToken: async () => 'local-vertex-test-token' });
const { axios, modelEndpoints } = await import('../../../lib/requestExecutor.js');
const { registerOpenAIResponsesRoute } = await import('../../../server/rest/openaiResponsesRoute.js');
const { registerAnthropicMessagesRoute } = await import('../../../server/rest/anthropicMessagesRoute.js');
const { registerOpenAICompletionsRoute } = await import('../../../server/rest/openaiCompletionsRoute.js');
const { nativePassthrough } = await import('../../../server/rest/nativePassthrough.js');

const routes = [
    { path: '/v1/responses', type: 'OPENAI-RESPONSES', register: registerOpenAIResponsesRoute,
        terminal: 'event: response.completed\r\ndata: {"type":"response.completed","response":{"id":"resp_test","usage":{"input_tokens":12,"output_tokens":4}}}\r\n\r\n' },
    { path: '/v1/messages', type: 'CLAUDE-ANTHROPIC', register: registerAnthropicMessagesRoute,
        terminal: 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":4}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n' },
    { path: '/v1/chat/completions', type: 'OPENAI-CHAT', register: registerOpenAICompletionsRoute,
        terminal: 'data: {"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\ndata: [DONE]\n\n' },
];

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function listen(t, server) {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.teardown(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return `http://127.0.0.1:${server.address().port}`;
}
async function harness(t, route, provider, options = {}) {
    const records = [], events = [], missing = [], requests = [];
    const original = { record: weeklyCostLimits.record, log: tokenUsageStore.log, info: logger.info };
    weeklyCostLimits.record = async (req, usage) => { req.weeklyCostRecorded = true; records.push(usage); };
    tokenUsageStore.log = () => {};
    logger.info = value => { try { events.push(JSON.parse(value)); } catch {} };
    t.teardown(() => { weeklyCostLimits.record = original.record; tokenUsageStore.log = original.log; logger.info = original.info; });
    const upstream = await listen(t, http.createServer(provider));
    const name = 'native-transport-test';
    modelEndpoints[name] = { type: route.type, name, params: { model: 'provider-model' }, endpoints: [{
        url: `${upstream}/provider`, headers: { Authorization: 'Bearer provider-test-credential' },
        limiter: options.limiter || { schedule: (_options, task) => task() },
    }] };
    t.teardown(() => { delete modelEndpoints[name]; });
    const app = express(); app.use(express.json());
    app.use((req, res, next) => { requests.push(req); next(); });
    app.use(createWeeklyCostMiddleware({ admit: async () => ({}) }, { onMissingUsage: event => missing.push(event) }));
    route.register(app, { native: { model: name } }, { [name]: 'native' }, {}, {});
    const proxy = await listen(t, http.createServer(app));
    function request(body = {}, headers = {}) {
        const result = deferred();
        const request = http.request(proxy + route.path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers } }, result.resolve);
        request.on('error', () => {});
        request.end(JSON.stringify({ model: name, stream: true, input: 'private-prompt', messages: [], ...body }));
        return { request, response: result.promise };
    }
    return { request, records, events, missing, requests };
}
async function body(response) {
    const chunks = []; for await (const chunk of response) chunks.push(chunk);
    return Buffer.concat(chunks);
}
async function observed(h) {
    await h.requests[0]?.cortexUsageObservation;
    await turn();
    return h.events.filter(event => event.event === 'native_passthrough_finished');
}

test.serial('a provider disconnect after receipt leaves the generation at one POST', async t => {
    let received = 0;
    const h = await harness(t, routes[0], (req, res) => {
        req.resume();
        req.once('end', () => { received++; res.destroy(); });
    });
    const response = await h.request().response;
    await body(response);
    t.is(response.statusCode, 502);
    t.is(received, 1);
});

for (const route of routes) {
    test.serial(`${route.path}: concurrent fragmented large streams survive stalled accounting`, async t => {
        t.timeout(30_000);
        const payload = Buffer.from('event: provider.unknown\ndata: ' + JSON.stringify({
            text: 'مرحبا 🌍 text and tool data '.repeat(16000),
        }) + '\n\n' + route.terminal);
        const h = await harness(t, route, async (req, res) => {
            const request = JSON.parse((await body(req)).toString());
            let seed = request.seed + 1;
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            for (let offset = 0; offset < payload.length;) {
                seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
                const size = 1 + seed % 8192;
                const chunk = payload.subarray(offset, offset + size); offset += chunk.length;
                if (!res.write(chunk)) await once(res, 'drain');
            }
            res.end();
        });
        // Completion must never wait for the durable accounting promise.
        weeklyCostLimits.record = (req, usage) => {
            req.weeklyCostRecorded = true; h.records.push(usage);
            return new Promise(() => {});
        };
        await Promise.all(Array.from({ length: 24 }, async (_, seed) => {
            const response = await h.request({ seed }).response;
            // Let socket/writable buffering build before the client consumes it.
            await turn(); await turn();
            t.deepEqual(await body(response), payload);
            t.true(response.complete);
        }));
        await Promise.all(h.requests.map(req => req.cortexUsageObservation)); await turn();
        const finished = h.events.filter(event => event.event === 'native_passthrough_finished');
        t.is(finished.length, 24); t.is(h.records.length, 24); t.is(h.missing.length, 0);
        t.true(finished.every(event => event.outcome === 'completed' && event.terminal_seen && !event.observation_error));
        t.is(new Set(finished.map(event => event.request_id)).size, 24);
        t.true(h.requests.every(req => req.listenerCount('aborted') === 0));
    });

    test.serial(`${route.path}: actual sockets preserve incremental SSE bytes and protocol headers`, async t => {
        const release = deferred();
        const prefix = Buffer.from(': keepalive\r\nid: 7\r\nretry: 250\r\nevent: provider.unknown\r\ndata: {"text":"مرحبا ');
        const tail = Buffer.from('🌍",\r\ndata: "extra":true}\r\n\r\n' + route.terminal);
        let received;
        const h = await harness(t, route, async (req, res) => {
            received = { headers: req.headers, body: JSON.parse((await body(req)).toString()) };
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Request-ID': 'provider-request', 'X-RateLimit-Remaining': '42' });
            res.write(prefix);
            await release.promise;
            // Split a UTF-8 code point and every CRLF boundary across writes.
            for (const byte of tail) { res.write(Buffer.from([byte])); await turn(); }
            res.end();
        });
        const response = await h.request({ stream_options: { include_usage: true }, custom_extension: { yes: true } }, {
            authorization: 'Bearer cortex-client-credential', 'anthropic-version': '2025-01-01',
            'anthropic-beta': 'test-beta', 'openai-beta': 'responses=test', 'x-client-request-id': 'client-request',
        }).response;
        const first = await once(response, 'data');
        t.deepEqual(first[0], prefix, 'partial event arrives before provider finishes it');
        t.is(h.records.length, 0);
        const rest = body(response); release.resolve();
        t.deepEqual(Buffer.concat([first[0], await rest]), Buffer.concat([prefix, tail]));
        const finished = await observed(h);
        t.is(response.statusCode, 200); t.is(response.headers['x-ratelimit-remaining'], '42');
        t.is(received.headers.authorization, 'Bearer provider-test-credential');
        t.is(received.headers['anthropic-beta'], 'test-beta'); t.is(received.headers['anthropic-version'], '2025-01-01');
        t.is(received.headers['openai-beta'], 'responses=test'); t.is(received.headers['x-client-request-id'], 'client-request');
        t.is(received.body.model, 'provider-model'); t.deepEqual(received.body.custom_extension, { yes: true });
        t.is(h.records.length, 1); t.is(h.records[0].input_tokens, 12); t.is(h.records[0].output_tokens, 4);
        t.is(h.missing.length, 0); t.is(finished.length, 1); t.true(finished[0].terminal_seen);
        t.is(finished[0].outcome, 'completed'); t.is(finished[0].provider_request_id, 'provider-request');
        t.false(JSON.stringify(finished).includes('private-prompt'));
    });

    test.serial(`${route.path}: raw JSON, HTTP errors, redirects and compressed bodies survive unchanged`, async t => {
        let variant = {};
        const h = await harness(t, route, async (req, res) => {
            await body(req);
            res.writeHead(variant.status, { 'Content-Type': 'application/json', 'Content-Length': variant.bytes.length,
                'Retry-After': '7', 'Content-Encoding': variant.encoding || 'identity',
                'Location': '/never-follow', 'Connection': 'keep-alive, x-private-hop', 'X-Private-Hop': 'omit-me' });
            res.end(variant.bytes);
        });
        for (const status of [201, 400, 401, 429, 503, 307]) {
            for (const compressed of [false, true]) {
                const raw = Buffer.from(' { "unknown" : [1,2], "usage": {"input_tokens":12,"output_tokens":4} }\n');
                variant = { status, bytes: compressed ? gzipSync(raw) : raw, encoding: compressed ? 'gzip' : 'identity' };
                const response = await h.request({ stream: status !== 201 }, { 'accept-encoding': 'gzip' }).response;
                t.deepEqual(await body(response), variant.bytes); t.is(response.statusCode, status);
                t.is(response.headers['content-encoding'], variant.encoding);
                t.is(response.headers['content-length'], String(variant.bytes.length));
                t.is(response.headers['retry-after'], '7'); t.is(response.headers.location, '/never-follow');
                t.falsy(response.headers['x-private-hop']);
                await h.requests.at(-1).cortexUsageObservation;
            }
        }
        t.is(h.records.length, 2, 'only the two successful JSON bodies report usage');
    });

    test.serial(`${route.path}: premature EOF is measured without fabricating a terminal event`, async t => {
        const payload = Buffer.from('event: response.created\ndata: {"type":"response.created"}\n\n');
        const h = await harness(t, route, (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(payload); });
        const response = await h.request().response;
        t.deepEqual(await body(response), payload);
        const finished = await observed(h);
        t.is(finished.length, 1); t.is(finished[0].outcome, 'upstream_eof_without_terminal');
        t.false(finished[0].terminal_seen); t.is(h.records.length, 0); t.is(h.missing.length, 1);
    });

    test.serial(`${route.path}: upstream resets retain close direction`, async t => {
        const reset = deferred(), providerClosed = deferred();
        const h = await harness(t, route, async (_req, res) => {
            res.on('close', providerClosed.resolve);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': first bytes\n\n');
            await reset.promise; res.destroy();
        });
        const response = await h.request().response;
        const bytes = []; response.on('data', chunk => bytes.push(chunk));
        await once(response, 'data');
        const closed = new Promise(resolve => response.once('close', resolve));
        reset.resolve(); await closed;
        t.false(response.complete); t.is(Buffer.concat(bytes).toString(), ': first bytes\n\n');
        t.is((await observed(h))[0].outcome, 'upstream_error');
        t.is(h.records.length, 0);
    });

    for (const headersSent of [false, true]) {
        test.serial(`${route.path}: client disconnect cancels upstream (headersSent=${headersSent})`, async t => {
            const started = deferred(), closed = deferred();
            const h = await harness(t, route, (_req, res) => {
                res.on('close', closed.resolve);
                if (headersSent) { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(': alive\n\n'); }
                started.resolve();
            });
            const client = h.request(); await started.promise;
            if (headersSent) { const response = await client.response; await once(response, 'data'); }
            client.request.destroy(); await closed.promise;
            const finished = await observed(h);
            t.is(finished.length, 1); t.is(finished[0].outcome, 'downstream_closed');
        });
    }

    test.serial(`${route.path}: client cancellation while queued prevents any provider call`, async t => {
        const queued = deferred(); let task, calls = 0;
        const h = await harness(t, route, (_req, res) => { calls++; res.end(); }, {
            limiter: { schedule: (_options, callback) => { task = callback; queued.resolve(); return new Promise(() => {}); } },
        });
        const { request } = h.request(); await queued.promise;
        const disconnected = once(h.requests[0].res, 'close'); request.destroy(); await disconnected;
        await task(); await turn();
        t.is(calls, 0); t.falsy(h.requests[0].weeklyCostUpstreamStarted);
        t.is((await observed(h))[0].outcome, 'downstream_closed');
    });
}

test.serial('Chat Completions requests usage by default and preserves explicit caller choices', async t => {
    const sent = [];
    const h = await harness(t, routes[2], async (req, res) => {
        sent.push(JSON.parse((await body(req)).toString()));
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('data: [DONE]\n\n');
    });
    for (const value of [undefined, false, true]) {
        const response = await h.request({ stream_options: { include_usage: value, provider_option: 'unchanged' } }).response;
        await body(response);
    }
    t.deepEqual(sent.map(request => request.stream_options.include_usage), [true, false, true]);
    t.true(sent.every(request => request.stream_options.provider_option === 'unchanged'));
});

for (const [route, type] of [[routes[1], 'CLAUDE-3-VERTEX'], [routes[1], 'CLAUDE-4-VERTEX'],
    [routes[2], 'OPENAI-VISION'], [routes[2], 'OPENAI-REASONING-VISION'], [routes[2], 'KIMI-CHAT']]) {
    test.serial(`${type}: native provider variant uses the byte relay`, async t => {
        let url, request;
        const h = await harness(t, { ...route, type }, async (req, res) => {
            url = req.url; request = JSON.parse((await body(req)).toString());
            res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(': heartbeat\n\n' + route.terminal);
        });
        const response = await h.request().response;
        t.is((await body(response)).toString(), ': heartbeat\n\n' + route.terminal);
        await observed(h); t.is(h.records.length, 1);
        if (type.includes('VERTEX')) {
            t.is(url, '/provider:streamRawPredict?alt=sse');
            t.is(request.anthropic_version, 'vertex-2023-10-16'); t.falsy(request.model);
        } else t.is(request.model, 'provider-model');
    });
}

test.serial('accounting promises and observer exceptions cannot delay or corrupt the relay', async t => {
    const h = await harness(t, routes[0], (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(routes[0].terminal);
    });
    weeklyCostLimits.record = req => { req.weeklyCostRecorded = true; return new Promise(() => {}); };
    tokenUsageStore.log = () => { throw new Error('side observer failure'); };
    const response = await h.request().response;
    t.is((await body(response)).toString(), routes[0].terminal);
    const finished = await observed(h);
    t.true(response.complete); t.is(finished.length, 1);
    t.is(finished[0].observation_error, 'observer_failed'); t.is(h.missing.length, 0);
});

test.serial('compressed SSE is observed separately while its wire bytes remain unchanged', async t => {
    const bytes = gzipSync(Buffer.from(routes[0].terminal));
    const h = await harness(t, routes[0], (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Encoding': 'gzip' }); res.end(bytes);
    });
    const response = await h.request({}, { 'accept-encoding': 'gzip' }).response;
    t.deepEqual(await body(response), bytes);
    const finished = await observed(h);
    t.is(h.records.length, 1); t.true(finished[0].terminal_seen); t.is(h.missing.length, 0);
});

test.serial('failure before provider headers returns a gateway status without invented SSE', async t => {
    const h = await harness(t, routes[0], req => { req.socket.destroy(); });
    const response = await h.request().response;
    t.is(response.statusCode, 502); t.is(JSON.parse((await body(response)).toString()).error.type, 'upstream_error');
    t.is((await observed(h))[0].outcome, 'upstream_request_error');
});

test.serial('Vertex cancellation during auth cannot start a provider request afterwards', async t => {
    const authStarted = deferred(), authToken = deferred();
    const helper = config.get('gcpAuthTokenHelper');
    config.set('gcpAuthTokenHelper', { getAccessToken: () => { authStarted.resolve(); return authToken.promise; } });
    t.teardown(() => config.set('gcpAuthTokenHelper', helper));
    let calls = 0;
    const h = await harness(t, { ...routes[1], type: 'CLAUDE-4-VERTEX' }, (_req, res) => { calls++; res.end(); });
    const client = h.request(); await authStarted.promise;
    const closed = once(h.requests[0].res, 'close'); client.request.destroy(); await closed;
    authToken.resolve('unused-test-token'); await turn();
    t.is(calls, 0); t.falsy(h.requests[0].weeklyCostUpstreamStarted);
    t.is((await observed(h))[0].outcome, 'downstream_closed');
});

test.serial('a broken compressed observer preserves bytes and reports uncertainty', async t => {
    const raw = Buffer.from('not actually compressed');
    const h = await harness(t, routes[0], (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Encoding': 'gzip' }); res.end(raw);
    });
    const response = await h.request().response;
    t.deepEqual(await body(response), raw);
    const finished = await observed(h);
    t.is(finished[0].observation_error, 'observation_decode_failed');
    t.is(finished[0].outcome, 'upstream_eof_unverified');
});

test.serial('provider SSE errors remain unchanged and are identified as provider failures', async t => {
    const raw = 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"provider detail"}}\n\n';
    const h = await harness(t, routes[1], (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(raw);
    });
    const response = await h.request().response;
    t.is((await body(response)).toString(), raw);
    const finished = await observed(h);
    t.is(response.statusCode, 200); t.is(finished[0].outcome, 'upstream_terminal_error');
    t.is(h.records.length, 0); t.false(JSON.stringify(finished).includes('provider detail'));
});

test.serial('relay pauses upstream for a slow writable, independently of observation', async t => {
    const original = axios.defaults.adapter;
    t.teardown(() => { axios.defaults.adapter = original; });
    const upstream = new PassThrough({ highWaterMark: 16 });
    axios.defaults.adapter = async () => ({ status: 200, data: upstream, headers: {} });
    let release, written = 0;
    const res = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) { written += chunk.length; release = callback; } });
    res.setHeader = () => {}; res.flushHeaders = () => {};
    const req = new PassThrough(); req.body = { stream: true }; req.path = '/v1/responses';
    await nativePassthrough({ req, res, requestId: 'backpressure', modelName: 'test', protocol: 'responses',
        endpoint: { limiter: { schedule: (_options, task) => task() } }, prepareRequest: async () => ({ url: 'https://provider.invalid' }) });
    upstream.write(Buffer.alloc(32));
    t.true(upstream.isPaused()); t.is(written, 32);
    upstream.write(Buffer.alloc(32)); t.is(written, 32, 'second chunk waits for downstream drain');
    release(); await turn(); t.is(written, 64);
    const finished = once(res, 'finish'); release(); upstream.end(); await finished;
    await req.cortexUsageObservation;
});

test('bounded observation failures and oversized events do not prevent later usage observation', async t => {
    const usages = [];
    const observer = createNativeUsageObserver({ protocol: 'responses', streaming: true, maxBytes: 256,
        onUsage: usage => usages.push(usage) });
    for (let i = 0; i < 10; i++) { observer.write(Buffer.from('x'.repeat(100))); await turn(); }
    observer.write(Buffer.from('\n\n' + routes[0].terminal)); observer.end();
    const state = await observer.done;
    t.is(state.observation_error, 'event_too_large'); t.true(state.terminal_seen); t.is(usages.length, 1);
    const broken = createNativeUsageObserver({ protocol: 'responses', streaming: true, onUsage() { throw new Error('test'); } });
    broken.write(Buffer.from(routes[0].terminal)); broken.end();
    t.is((await broken.done).observation_error, 'observer_failed');
    const backlogged = createNativeUsageObserver({ protocol: 'responses', streaming: true, maxBytes: 32, onUsage() {} });
    backlogged.write(Buffer.alloc(33));
    t.is((await backlogged.done).observation_error, 'observer_backlog');
});
