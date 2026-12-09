import test from 'ava';
import http from 'node:http';
import { once } from 'node:events';
import { setImmediate as turn } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import express from 'express';
import { config } from '../../../config.js';
import { createApiKeyMiddleware } from '../../../server/apiKeyAuth.js';
import { createNativeUsageObserver } from '../../../server/rest/nativeUsageObserver.js';
import { weeklyCostLimits, createWeeklyCostMiddleware } from '../../../server/rest/weeklyCostMiddleware.js';
import tokenUsageStore from '../../../lib/TokenUsageStore.js';
import logger from '../../../lib/logger.js';

config.set('storageConnectionString', '');
config.set('enableCache', false);
config.set('gcpAuthTokenHelper', { getAccessToken: async () => 'vertex-test-key' });
const { modelEndpoints } = await import('../../../lib/requestExecutor.js');
const { registerGeminiRoute } = await import('../../../server/rest/geminiRoute.js');
const { buildRestChatRoutes, buildRestEndpoints } = await import('../../../server/rest.js');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { resolve, promise }; };
const usage = { promptTokenCount: 12, cachedContentTokenCount: 5, candidatesTokenCount: 4, thoughtsTokenCount: 6, totalTokenCount: 22 };
const fixture = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'مرحبا 🌍', thoughtSignature: 'opaque-signature' }] }, finishReason: 'STOP' }], usageMetadata: usage, modelVersion: 'gemini-4-neon', responseId: 'response-test' };
async function bytes(stream) { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return Buffer.concat(chunks); }
async function listen(t, app) {
    const server = http.createServer(app); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    t.teardown(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return `http://127.0.0.1:${server.address().port}`;
}
async function harness(t, provider, options = {}) {
    const records = [], events = [], requests = [], missing = [], admitted = [];
    const original = { record: weeklyCostLimits.record, log: tokenUsageStore.log, info: logger.info, auth: config.get('gcpAuthTokenHelper') };
    weeklyCostLimits.record = async (req, data) => { req.weeklyCostRecorded = true; records.push(data); };
    tokenUsageStore.log = () => {};
    logger.info = value => { try { events.push(JSON.parse(value)); } catch {} };
    config.set('gcpAuthTokenHelper', options.auth || { getAccessToken: async () => 'vertex-test-key' });
    t.teardown(() => { weeklyCostLimits.record = original.record; tokenUsageStore.log = original.log; logger.info = original.info; config.set('gcpAuthTokenHelper', original.auth); delete modelEndpoints['gemini-native-test']; });
    const upstream = await listen(t, provider);
    modelEndpoints['gemini-native-test'] = { name: 'gemini-native-test', type: 'GEMINI-3-REASONING-VISION', maxTokenLength: 1048576, maxReturnTokens: 65536,
        emulateOpenAIChatModel: 'gemini-4-neon', metadata: { displayName: 'Gemini fixture' }, endpoints: [{ name: 'fixture', url: upstream + (options.direct ? '/v1beta/models/provider-id' : '/v1/projects/test/locations/global/publishers/google/models/provider-id'),
            headers: options.direct ? { 'x-goog-api-key': 'provider-test-key' } : {}, limiter: options.limiter || { schedule: (_opts, task) => task() } }] };
    const pathways = { native: { model: 'gemini-native-test' } }, aliases = { 'gemini-4-neon': 'native', 'gemini-test-alias': 'native' };
    const app = express(); app.use(createApiKeyMiddleware(['cortex-test-key'])); app.use(express.json());
    app.use((req, res, next) => { requests.push(req); next(); });
    const costMiddleware = createWeeklyCostMiddleware({ admit: async key => { admitted.push(key); if (options.rejectBudget) throw Object.assign(new Error(), { code: 'weekly_cost_limit_exceeded', budget: { weeklyUsd: 5, spentMicros: 6000000 } }); return {}; } }, { onMissingUsage: event => missing.push(event) });
    registerGeminiRoute(app, pathways, aliases, {}, {}, { costMiddleware });
    app.get('/v1/models', (_req, res) => res.json({ object: 'list', data: [] }));
    const root = await listen(t, app);
    const request = (method = 'generateContent', body = { contents: [{ role: 'user', parts: [{ text: 'private fixture' }] }] }, options = {}) => fetch(root + (options.path || `/gemini/v1beta/models/gemini-4-neon:${method}`), {
        method: options.get ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(options.noAuth ? {} : { 'x-goog-api-key': 'cortex-test-key' }), ...options.headers },
        ...(options.get ? {} : { body: JSON.stringify(body) }), signal: options.signal, redirect: 'manual',
    });
    return { root, request, records, events, requests, missing, admitted };
}
async function observed(h) { await Promise.all(h.requests.map(req => req.cortexUsageObservation)); await turn(); return h.events.filter(e => e.event === 'native_passthrough_finished'); }

test.serial('Gemini namespaces authenticate, discover and paginate aliases without changing OpenAI models', async t => {
    let upstreamCalls = 0;
    const h = await harness(t, (_req, res) => { upstreamCalls++; res.end('{}'); });
    for (const prefix of ['/gemini/v1beta', '/gemini/v1', '/v1beta']) {
        let r = await h.request(null, null, { get: true, path: `${prefix}/models?pageSize=1` });
        const page = await r.json(); t.is(r.status, 200); t.is(page.models.length, 1); t.is(page.nextPageToken, '1');
        t.is(page.models[0].name, 'models/gemini-4-neon'); t.is(page.models[0].inputTokenLimit, 1048576);
        r = await h.request(null, null, { get: true, path: `${prefix}/models?pageSize=1&pageToken=1` });
        t.is((await r.json()).models[0].name, 'models/gemini-test-alias');
        r = await h.request(null, null, { get: true, path: `${prefix}/models/gemini-4-neon`, noAuth: true, headers: { authorization: 'Bearer cortex-test-key' } });
        t.true((await r.json()).supportedGenerationMethods.includes('countTokens'));
    }
    const invalid = await h.request(null, null, { get: true, path: '/v1beta/models?pageSize=-1' }); t.is(invalid.status, 400);
    const query = await h.request(null, null, { get: true, noAuth: true, path: '/v1beta/models?key=cortex-test-key' }); t.is(query.status, 200);
    const denied = await h.request(null, null, { get: true, noAuth: true, path: '/v1beta/models' }); t.is(denied.status, 401); t.is((await denied.json()).error.status, 'UNAUTHENTICATED');
    const wrong = await h.request(null, null, { get: true, path: '/v1beta/models', headers: { authorization: 'Bearer invalid-key' } }); t.is(wrong.status, 401, 'existing credential precedence is unchanged');
    const oai = await h.request(null, null, { get: true, path: '/v1/models', noAuth: true, headers: { 'x-api-key': 'cortex-test-key' } }); t.is((await oai.json()).object, 'list');
    const wrongNamespace = await h.request(null, null, { get: true, path: '/v1/models?key=cortex-test-key', noAuth: true }); t.is(wrongNamespace.status, 401);
    t.is(h.admitted.length, 0); t.is(upstreamCalls, 0);
});

test.serial('Gemini native JSON preserves fields and signatures, isolates credentials and meters thinking', async t => {
    let received;
    const payload = Buffer.from(' ' + JSON.stringify(fixture) + '\n');
    const h = await harness(t, async (req, res) => { received = { path: req.url, headers: req.headers, body: JSON.parse(await bytes(req)) }; res.writeHead(200, { 'content-type': 'application/json' }); res.end(payload); });
    const body = { contents: [{ role: 'model', parts: [{ functionCall: { name: 'lookup', args: { key: 'a' } }, thoughtSignature: 'private-signature' }] }], systemInstruction: { parts: [{ text: 'private system' }] }, generationConfig: { thinkingConfig: { thinkingLevel: 'XHIGH' }, temperature: 0.23 }, customExtension: { nested: true } };
    const r = await h.request('generateContent', body, { path: '/v1beta/models/gemini-4-neon:generateContent?key=never-forward', headers: { 'x-goog-api-client': 'genai-js/test', 'x-goog-user-project': 'client-project' } });
    t.deepEqual(Buffer.from(await r.arrayBuffer()), payload); t.deepEqual(received.body, body);
    t.is(received.path, '/v1/projects/test/locations/global/publishers/google/models/provider-id:generateContent');
    t.is(received.headers.authorization, 'Bearer vertex-test-key'); t.falsy(received.headers['x-goog-api-key']); t.falsy(received.headers['x-goog-user-project']); t.is(received.headers['x-goog-api-client'], 'genai-js/test');
    const events = await observed(h); t.is(h.records.length, 1); t.is(h.records[0].input_tokens, 7); t.is(h.records[0].output_tokens, 10); t.is(h.records[0].cache_read_input_tokens, 5); t.is(h.records[0].total_tokens, 22);
    t.false(h.records[0].stream); t.is(h.missing.length, 0); t.true(events[0].terminal_seen);
    t.false(JSON.stringify(events).includes('private')); t.false(JSON.stringify(events).includes('vertex-test-key'));
});

test.serial('Gemini streams partial UTF-8 bytes unchanged and settles the final usage snapshot once', async t => {
    const release = deferred(); let received;
    const prefix = Buffer.from(': heartbeat\r\nid: 1\r\ndata: {"candidates":[{"index":0,"content":{"parts":[{"text":"مرحبا ');
    const rest = Buffer.from('🌍"}]}}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":1}}\r\n\r\ndata: ' + JSON.stringify(fixture) + '\n\n');
    const h = await harness(t, async (req, res) => { received = { path: req.url, body: JSON.parse(await bytes(req)) }; res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(prefix); await release.promise; for (const b of rest) { res.write(Buffer.from([b])); await turn(); } res.end(); });
    const r = await h.request('streamGenerateContent'); const reader = r.body.getReader();
    t.deepEqual(Buffer.from((await reader.read()).value), prefix, 'partial provider event is forwarded before it is complete');
    t.is(h.records.length, 0); release.resolve(); const chunks = [prefix];
    for (;;) { const part = await reader.read(); if (part.done) break; chunks.push(Buffer.from(part.value)); }
    t.deepEqual(Buffer.concat(chunks), Buffer.concat([prefix, rest])); t.true(received.path.endsWith(':streamGenerateContent?alt=sse')); t.false(Object.hasOwn(received.body, 'stream')); t.false(Object.hasOwn(received.body, 'model'));
    const events = await observed(h); t.is(h.records.length, 1); t.is(h.records[0].output_tokens, 10); t.true(h.records[0].stream); t.is(events[0].outcome, 'completed'); t.is(events[0].response_id, 'response-test');
});

test.serial('native cache opt-out reaches Vertex and records zero writes on an accepted generation', async t => {
    let body;
    const h = await harness(t, async (req, res) => {
        body = JSON.parse(await bytes(req));
        res.end(JSON.stringify({ ...fixture, modelVersion: 'provider-revision', usageMetadata: { ...usage, cachedContentTokenCount: 0 } }));
    });
    const response = await h.request('generateContent', { contents: [], cacheControl: { mode: 'off' } });
    await response.json();
    await observed(h);
    t.deepEqual(body.cacheControl, { mode: 'off' });
    t.is(h.records[0].cache_creation_input_tokens, 0);
    t.is(h.records[0].model, 'gemini-4-neon');
});

test.serial('Gemini token counting forwards to the selected model without generation accounting', async t => {
    let received;
    const h = await harness(t, async (req, res) => { received = { path: req.url, body: JSON.parse(await bytes(req)) }; res.end('{"totalTokens":17}'); });
    const r = await h.request('countTokens', { generateContentRequest: { model: 'models/client-model', contents: [{ parts: [{ text: 'test' }] }] } });
    t.deepEqual(await r.json(), { totalTokens: 17 });
    t.true(received.path.endsWith('/models/provider-id:countTokens'));
    t.is(received.body.model, 'projects/test/locations/global/publishers/google/models/provider-id');
    t.deepEqual(received.body.contents, [{ parts: [{ text: 'test' }] }]);
    t.false(Object.hasOwn(received.body, 'generateContentRequest'));
    await observed(h); t.is(h.records.length, 0); t.is(h.admitted.length, 0); t.is(h.missing.length, 0);
});

test.serial('a body model cannot override the configured Gemini route', async t => {
    let received;
    const h = await harness(t, async (req, res) => { received = JSON.parse(await bytes(req)); res.end(JSON.stringify(fixture)); });
    const r = await h.request('generateContent', { model: 'projects/other/models/uncatalogued', contents: [] });
    t.is(r.status, 200); await r.text(); await observed(h);
    t.is(received.model, 'projects/test/locations/global/publishers/google/models/provider-id');
});

test.serial('Gemini errors and compressed bodies are relayed without charges or redirects', async t => {
    let status = 429; const raw = Buffer.from('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"provider rejection"}}');
    const h = await harness(t, (_req, res) => { res.writeHead(status, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'retry-after': '7', location: '/do-not-follow' }); res.end(gzipSync(raw)); });
    for (const code of [429, 400, 307]) {
        status = code; const r = await h.request('streamGenerateContent'); t.is(r.status, code); t.is(r.headers.get('retry-after'), '7'); t.deepEqual(Buffer.from(await r.arrayBuffer()), raw);
    }
    await observed(h); t.is(h.records.length, 0);
});

test.serial('Gemini supports configured direct API credentials without consulting Vertex auth', async t => {
    let headers;
    const h = await harness(t, (req, res) => { headers = req.headers; res.end(JSON.stringify(fixture)); }, { direct: true, auth: { getAccessToken: () => { throw new Error('Must not call Vertex'); } } });
    const r = await h.request(); t.is(r.status, 200); await r.text(); await observed(h);
    t.is(headers['x-goog-api-key'], 'provider-test-key'); t.falsy(headers.authorization);
});

test.serial('Gemini rejects unknown routes and exhausted budgets before contacting a provider', async t => {
    let calls = 0;
    const h = await harness(t, (_req, res) => { calls++; res.end('{}'); }, { rejectBudget: true });
    for (const path of ['/v1beta/models/unknown:generateContent', '/v1beta/models/gemini-4-neon:delete', '/v1beta/models/https%3A%2F%2Fother:generateContent']) {
        const response = await h.request(null, {}, { path });
        t.is(response.status, 404);
        t.true((await response.json()).error.message.includes('GET /v1beta/models'));
    }
    t.is((await h.request()).status, 429); t.is(calls, 0);
});

test.serial('Gemini cancellation while Vertex auth is pending prevents a late upstream request', async t => {
    const started = deferred(), release = deferred(); let calls = 0;
    const h = await harness(t, (_req, res) => { calls++; res.end('{}'); }, { auth: { getAccessToken: async () => { started.resolve(); return release.promise; } } });
    const controller = new AbortController(); const request = h.request('streamGenerateContent', {}, { signal: controller.signal }).catch(() => {});
    await started.promise; const closed = once(h.requests[0].res, 'close'); controller.abort(); await request; await closed; release.resolve('late-token'); await turn(); await turn();
    t.is(calls, 0); t.is((await observed(h))[0].outcome, 'downstream_closed');
});

test('Gemini observer waits for all candidates and handles a separate trailing usage event', async t => {
    const reported = [];
    const observer = createNativeUsageObserver({ protocol: 'gemini', streaming: true, candidateCount: 2, onUsage: usage => reported.push(usage) });
    observer.write(Buffer.from('data: {"candidates":[{"index":0,"finishReason":"STOP"}]}\n\n')); await turn();
    t.false(observer.state.terminal_seen); t.is(reported.length, 0);
    observer.write(Buffer.from('data: {"candidates":[{"index":1,"finishReason":"MAX_TOKENS"}]}\n\ndata: ' + JSON.stringify({ usageMetadata: usage }) ));
    observer.end(); await observer.done;
    t.true(observer.state.terminal_seen); t.is(reported.length, 1); t.is(reported[0].output_tokens, 10);
});

test('Gemini unfinished or out-of-range candidates do not invent a terminal event', async t => {
    const observer = createNativeUsageObserver({ protocol: 'gemini', streaming: true, onUsage() {} });
    observer.write(Buffer.from('data: {"candidates":[{"index":0,"finishReason":"FINISH_REASON_UNSPECIFIED"},{"index":1000,"finishReason":"STOP"}]}\n\n'));
    observer.end(); await observer.done;
    t.false(observer.state.terminal_seen);
});

test.serial('existing API-key headers, query keys and GraphQL failures keep their auth contract', async t => {
    const app = express(); app.use(createApiKeyMiddleware(['existing-key']));
    app.use((_req, res) => res.json({ authorized: true }));
    const root = await listen(t, app);
    for (const headers of [{ 'cortex-api-key': 'existing-key' }, { 'x-api-key': 'existing-key' }, { authorization: 'Bearer existing-key' }]) {
        t.is((await fetch(root + '/v1/models', { headers })).status, 200);
    }
    t.is((await fetch(root + '/graphql?cortex-api-key=existing-key')).status, 200);
    const bad = await fetch(root + '/graphql', { headers: { 'content-type': 'application/graphql' } });
    t.is(bad.status, 401); t.is((await bad.json()).errors[0].extensions.code, 'UNAUTHENTICATED');
    t.is((await fetch(root + '/v1beta/models?key=existing-key&key=another')).status, 401);
});

test.serial('Cortex registers the native Gemini namespace alongside existing REST routes', async t => {
    const app = express(); config.set('enableRestEndpoints', true);
    buildRestEndpoints({}, app, {}, config);
    const paths = app._router.stack.filter(layer => layer.route).map(layer => layer.route.path);
    t.true(paths.includes('/gemini/v1beta/models/:operation')); t.true(paths.includes('/v1beta/models'));
    t.true(paths.includes('/v1/models')); t.true(paths.includes('/v1/responses'));
});

test('config maps native Gemini Flash Lite REST aliases to gemini-flash-lite-35', async t => {
    const { readFileSync } = await import('node:fs');
    const defaultConfig = JSON.parse(readFileSync(new URL('../../../config/default.example.json', import.meta.url), 'utf8'));
    const routes = buildRestChatRoutes({ 'gemini-flash-lite-35': 'sys_openai_chat_gemini_flash_lite_35' }, defaultConfig.models);
    for (const alias of ['gemini-3.1-flash-lite-preview', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']) {
        t.is(routes[alias], 'sys_openai_chat_gemini_flash_lite_35');
    }
});
