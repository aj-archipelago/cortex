// Regression guards for the Gemini speed options (thinkingBudget,
// responseMimeType, mediaResolution, explicit context caching):
// - every caller that does not opt in sends exactly what it sent before;
// - the cache fallback works through the real modelPlugin.executeRequest and
//   requestExecutor, which re-wrap provider errors and drop their status;
// - the cache's failure memory stays bounded.
// HTTP is faked at axios.post, below requestExecutor, as cancelRequestAbort does.
import test from 'ava';
import fs from 'fs';
import Gemini15ChatPlugin from '../../../server/plugins/gemini15ChatPlugin.js';
import Gemini15VisionPlugin from '../../../server/plugins/gemini15VisionPlugin.js';
import Gemini25ImagePlugin from '../../../server/plugins/gemini25ImagePlugin.js';
import Gemini3ReasoningVisionPlugin from '../../../server/plugins/gemini3ReasoningVisionPlugin.js';
import CortexRequest from '../../../lib/cortexRequest.js';
import { axios } from '../../../lib/requestExecutor.js';
import {
    GeminiContextCache,
    cachedRequestErrorStatus,
    isMissingCachedContentError,
    isRejectedCachedRequestError,
} from '../../../lib/geminiContextCache.js';

const configPath = new URL('../../../config/default.example.json', import.meta.url);
const models = JSON.parse(fs.readFileSync(configPath, 'utf8')).models;
const configured = (name) => {
    const m = models[name] || (name === 'gemini-pro-25-vision' ? {
        type: 'GEMINI-1.5-VISION',
        endpoints: [{
            name: 'US-CENTRAL1 GEMINI-PRO-2.5-VISION',
            url: 'https://us-central1-aiplatform.googleapis.com/v1/projects/example-gcp-project/locations/us-central1/publishers/google/models/gemini-2.5-pro',
            headers: { 'Content-Type': 'application/json' },
            requestsPerSecond: 10,
        }],
        maxTokenLength: 1048576,
        maxReturnTokens: 65535,
        supportsStreaming: true,
    } : null);
    if (!m) return { name };
    return {
        name,
        ...m,
        endpoints: m.endpoints?.map(ep => ({
            ...ep,
            url: ep.url
                .replace('{{GCP_PROJECT_ID}}', 'example-gcp-project')
                .replace(/\{\{GCP_REGION\}\}/g, 'us-central1'),
        })),
    };
};

const SAFETY = [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' }];
const CACHE_NAME = 'projects/123/locations/us-central1/cachedContents/456';
// The generationConfig every Gemini 1.5/2.5 request carried before these options.
const BASE_GENERATION_KEYS = ['maxOutputTokens', 'temperature', 'topK', 'topP'];

// Orbit's chat shape, which is the one shape the cache takes.
const orbitMessages = (question = 'What is the target audience?') => ([
    { role: 'system', content: 'Answer only from the guide.' },
    {
        role: 'user',
        content: [
            JSON.stringify({ type: 'image_url', gcs: 'gs://orbit-guides/guide.pdf', url: 'https://storage.example/guide.pdf' }),
            'This is the Audience Development Guide.',
        ],
    },
    { role: 'assistant', content: 'Understood. I will answer from the guide.' },
    { role: 'user', content: question },
]);

// A plain chat as other Cortex callers send it.
const plainMessages = [
    { role: 'system', content: 'You are helpful.' },
    { role: 'user', content: 'Hello' },
];

// An endpoint requestExecutor can schedule on without a real limiter.
const routable = (model) => ({
    ...model,
    endpoints: model.endpoints.map((endpoint) => ({
        ...endpoint,
        limiter: { schedule: (_options, task) => task() },
    })),
});

const createPlugin = (PluginClass, model, messages) => {
    const plugin = new PluginClass({ name: 'run_workspace_prompt', prompt: 'unused', toolCallback: () => {} }, model);
    plugin.getCompiledPrompt = () => ({ modelPromptMessages: messages, tokenLength: 100 });
    plugin.config = { get: (key) => (key === 'gcpAuthTokenHelper' ? { getAccessToken: async () => 'test-token' } : undefined) };
    return plugin;
};

const realRequest = (model, requestId) => new CortexRequest({
    model,
    pathwayResolver: {
        requestId,
        model,
        pathway: { name: 'run_workspace_prompt', timeout: 120, geminiSafetySettings: SAFETY },
    },
});

const okBody = (text = 'An answer') => ({
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 120010, cachedContentTokenCount: 120000 },
});

// Fakes axios.post for one test; every call is recorded with a copy of its body.
const fakeProvider = async (t, respond, run) => {
    const calls = [];
    const original = axios.post;
    axios.post = async (url, data) => {
        const call = { url, data: JSON.parse(JSON.stringify(data)) };
        calls.push(call);
        return respond(call, calls.length);
    };
    try {
        return { result: await run(), calls };
    } finally {
        axios.post = original;
    }
};

// A cache that already holds a live entry for Orbit's prefix on `model`, so the
// next request goes out cached. Creation never reaches the network.
const warmCache = async (model, PluginClass = Gemini15VisionPlugin) => {
    const now = { value: 1_000_000 };
    const creates = [];
    const cache = new GeminiContextCache({
        now: () => now.value,
        log: { warn: () => {}, info: () => {}, debug: () => {} },
        post: async (url, body) => {
            creates.push({ url, body });
            return { data: { name: CACHE_NAME, expireTime: new Date(now.value + 900_000).toISOString() } };
        },
        patch: async () => { throw new Error('no extension in this test'); },
    });
    const warmer = createPlugin(PluginClass, model, orbitMessages('Warm-up'));
    warmer.geminiContextCache = cache;
    warmer.executeRequest = async () => 'warm';
    await warmer.execute('', { stream: false, contextCache: true }, { prompt: '' }, realRequest(model, 'warm'));
    await cache.waitForPendingCreations();
    return { cache, creates };
};

// ===== Callers that do not opt in send what they sent before =====

const plainCalls = [
    ['the 2.5 Flash vision plugin', Gemini15VisionPlugin, 'gemini-flash-25-vision'],
    ['the 2.5 Pro vision plugin', Gemini15VisionPlugin, 'gemini-pro-25-vision'],
    ['the 2.5 Flash chat plugin', Gemini15ChatPlugin, 'gemini-flash-25-vision'],
];

for (const [label, PluginClass, name] of plainCalls) {
    test.serial(`${label} sends an unchanged body through the real request path when no option is set`, async (t) => {
        const model = routable(configured(name));
        const plugin = createPlugin(PluginClass, model, plainMessages);
        const { calls } = await fakeProvider(t, () => ({ status: 200, data: okBody() }), () =>
            plugin.execute('', { stream: false, reasoningEffort: '' }, { prompt: '' }, realRequest(model, `plain-${name}`)));

        t.is(calls.length, 1);
        t.true(calls[0].url.endsWith(':generateContent'));
        t.deepEqual(Object.keys(calls[0].data.generationConfig).sort(), BASE_GENERATION_KEYS);
        t.false('cachedContent' in calls[0].data);
        t.truthy(calls[0].data.systemInstruction);
    });
}

test('Orbit-shaped chats are sent uncached and nothing is created unless contextCache is true', async (t) => {
    const model = configured('gemini-flash-25-vision');
    for (const contextCache of [undefined, false, 'false', '', 0]) {
        const creates = [];
        const plugin = createPlugin(Gemini15VisionPlugin, model, orbitMessages());
        plugin.geminiContextCache = new GeminiContextCache({
            log: { warn: () => {}, info: () => {}, debug: () => {} },
            post: async (url, body) => { creates.push({ url, body }); return { data: {} }; },
        });
        const sent = [];
        plugin.executeRequest = async (request) => { sent.push(JSON.parse(JSON.stringify(request.data))); return 'ok'; };
        await plugin.execute('', { stream: false, contextCache }, { prompt: '' }, realRequest(model, 'no-cache'));
        await plugin.geminiContextCache.waitForPendingCreations();

        t.is(creates.length, 0, `contextCache ${JSON.stringify(contextCache)} created a cache`);
        t.false('cachedContent' in sent[0]);
        t.is(sent[0].contents.length, 3, 'all turns are sent');
    }
});

// The memory, grammar and repair pathways send reasoningEffort 'none' on
// cortex-default-small-fast, whose Gemini member is a Gemini 3 model.
test('reasoningEffort none on the Gemini member of cortex-default-small-fast keeps its thinkingLevel and gains nothing', (t) => {
    const model = configured('gemini-flash-37-vision');
    t.is(model.type, 'GEMINI-3-REASONING-VISION');
    const plugin = createPlugin(Gemini3ReasoningVisionPlugin, model, plainMessages);
    const config = plugin.getRequestParameters('', { reasoningEffort: 'none' }, { prompt: '' }, realRequest(model, 'memory')).generationConfig;

    t.truthy(config.thinkingConfig?.thinkingLevel);
    t.false('thinkingBudget' in config.thinkingConfig);
    t.false('responseMimeType' in config);
    t.false('mediaResolution' in config);
});

// sys_entity_agent defaults to 'low'; REST clients send reasoning_effort.
test('reasoning efforts other than none or minimal leave Gemini 2.5 thinking dynamic', (t) => {
    for (const name of ['gemini-flash-25-vision', 'gemini-pro-25-vision']) {
        const model = configured(name);
        const plugin = createPlugin(Gemini15VisionPlugin, model, plainMessages);
        for (const reasoningEffort of ['low', 'medium', 'high', 'xhigh', 'max', 'LOW', 'auto']) {
            const config = plugin.getRequestParameters('', { reasoningEffort }, { prompt: '' }, realRequest(model, 'effort')).generationConfig;
            t.false('thinkingConfig' in config, `${name} ${reasoningEffort}`);
        }
    }
});

test('a REST client asking for minimal or none reasoning on Gemini 2.5 Flash gets thinking off', (t) => {
    const model = configured('gemini-flash-25-vision');
    const plugin = createPlugin(Gemini15VisionPlugin, model, plainMessages);
    for (const reasoningEffort of ['minimal', 'none', ' None ']) {
        const config = plugin.getRequestParameters('', { reasoningEffort }, { prompt: '' }, realRequest(model, 'rest')).generationConfig;
        t.deepEqual(config.thinkingConfig, { thinkingBudget: 0 }, reasoningEffort);
    }
});

test('the 2.5 image model takes no thinking budget and is never cached', async (t) => {
    const model = configured('gemini-flash-25-image');
    const plugin = createPlugin(Gemini25ImagePlugin, model, orbitMessages());
    const config = plugin.getRequestParameters('', { reasoningEffort: 'none' }, { prompt: '' }, realRequest(model, 'image')).generationConfig;
    t.false('thinkingBudget' in (config.thinkingConfig || {}));

    const creates = [];
    plugin.geminiContextCache = new GeminiContextCache({
        log: { warn: () => {}, info: () => {}, debug: () => {} },
        post: async (url, body) => { creates.push({ url, body }); return { data: {} }; },
    });
    plugin.executeRequest = async () => 'ok';
    await plugin.execute('', { stream: false, contextCache: true }, { prompt: '' }, realRequest(model, 'image'));
    await plugin.geminiContextCache.waitForPendingCreations();
    t.is(creates.length, 0);
});

// ===== The cache fallback through the real request path =====

const cachedFailures = [
    ['a cache Vertex no longer has (404 NOT_FOUND)', 404, 'CachedContent not found (or permission denied)', 'NOT_FOUND'],
    ['a cache this caller may not read (403 PERMISSION_DENIED)', 403, 'Permission denied on resource cachedContents/456', 'PERMISSION_DENIED'],
    ['a cached request Vertex refuses (400 INVALID_ARGUMENT)', 400, 'Request contains an invalid argument.', 'INVALID_ARGUMENT'],
    ['a 4xx with an unfamiliar status text (422)', 422, 'Unprocessable', 'UNPROCESSABLE'],
];

for (const [label, status, message, statusText] of cachedFailures) {
    test.serial(`${label} falls back to one uncached request through modelPlugin and requestExecutor`, async (t) => {
        const model = routable(configured('gemini-flash-25-vision'));
        const { cache } = await warmCache(model);
        const plugin = createPlugin(Gemini15VisionPlugin, model, orbitMessages('Second question'));
        plugin.geminiContextCache = cache;

        const { result, calls } = await fakeProvider(t, (call) => (
            call.data.cachedContent
                ? { status, statusText, data: { error: { code: status, message, status: statusText } } }
                : { status: 200, data: okBody('Uncached answer') }
        ), () => plugin.execute('', { stream: false, contextCache: true }, { prompt: '' }, realRequest(model, `fallback-${status}`)));

        t.is(String(result), 'Uncached answer');
        t.is(calls.length, 2);
        t.is(calls[0].data.cachedContent, CACHE_NAME);
        t.false('systemInstruction' in calls[0].data);
        t.false('cachedContent' in calls[1].data);
        t.truthy(calls[1].data.systemInstruction);
        t.is(calls[1].data.contents.length, 3, 'the uncached retry sends every turn');

        // The next request does not reuse a cache that failed.
        const next = createPlugin(Gemini15VisionPlugin, model, orbitMessages('Third question'));
        next.geminiContextCache = cache;
        const after = await fakeProvider(t, () => ({ status: 200, data: okBody() }), () =>
            next.execute('', { stream: false, contextCache: true }, { prompt: '' }, realRequest(model, `after-${status}`)));
        t.false('cachedContent' in after.calls[0].data);
        await cache.waitForPendingCreations();
    });
}

test.serial('a failure the uncached request shares is reported, not hidden', async (t) => {
    const model = routable(configured('gemini-flash-25-vision'));
    const { cache } = await warmCache(model);
    const plugin = createPlugin(Gemini15VisionPlugin, model, orbitMessages('Second question'));
    plugin.geminiContextCache = cache;

    const failure = await fakeProvider(t, () => ({
        status: 400,
        statusText: 'INVALID_ARGUMENT',
        data: { error: { code: 400, message: 'The prompt is too long.', status: 'INVALID_ARGUMENT' } },
    }), () => plugin.execute('', { stream: false, contextCache: true }, { prompt: '' }, realRequest(model, 'both-fail'))
        .then(() => null, (error) => error));

    t.true(failure.result instanceof Error);
    t.regex(failure.result.message, /The prompt is too long/);
    t.is(failure.calls.length, 2, 'one cached attempt and one uncached retry, no more');
});

// ===== Classifying the errors requestExecutor and modelPlugin produce =====

test('the provider status is read from the re-wrapped error message', (t) => {
    const wrapped = (inner) => new Error(`Execution failed for run_workspace_prompt: ${inner}`);
    t.is(cachedRequestErrorStatus(wrapped('HTTP error: 404 Not Found\nResponse data: {}')), 404);
    t.is(cachedRequestErrorStatus(wrapped('Request failed with status 403')), 403);
    t.is(cachedRequestErrorStatus(wrapped('Request failed with status code 400')), 400);
    t.is(cachedRequestErrorStatus(Object.assign(new Error('x'), { status: 409 })), 409);
    t.is(cachedRequestErrorStatus(Object.assign(new Error('x'), { response: { status: 410 } })), 410);
    t.is(cachedRequestErrorStatus(wrapped('socket hang up')), undefined);
    t.is(cachedRequestErrorStatus(wrapped('took 404 ms')), undefined, 'a bare number is not a status');
});

test('only client errors other than timeouts and rate limits count as cache problems', (t) => {
    const wrapped = (status, text = '') => new Error(`Execution failed for run_workspace_prompt: HTTP error: ${status} ${text}`);
    for (const status of [400, 401, 403, 404, 409, 422]) {
        t.true(isRejectedCachedRequestError(wrapped(status)) || isMissingCachedContentError(wrapped(status)), String(status));
    }
    for (const status of [408, 429, 500, 502, 503, 504]) {
        t.false(isRejectedCachedRequestError(wrapped(status, 'Service Unavailable')), String(status));
        t.false(isMissingCachedContentError(wrapped(status, 'Service Unavailable')), String(status));
    }
    t.false(isRejectedCachedRequestError(new Error('socket hang up')));
    t.false(isRejectedCachedRequestError(new Error('timeout of 600000ms exceeded')));
});

// ===== Bounded memory =====

test('the not-cacheable memory stays within its bound and keeps the newest keys', (t) => {
    const now = { value: 1_000 };
    const cache = new GeminiContextCache({
        now: () => now.value,
        log: { warn: () => {}, info: () => {}, debug: () => {} },
        maxEntries: 3,
    });
    for (let index = 0; index < 10; index += 1) {
        cache.markUncacheable(`key-${index}`, 'test');
        now.value += 1;
    }
    t.true(cache.uncacheable.size <= 3);
    t.true(cache.uncacheable.has('key-9'));
    t.false(cache.uncacheable.has('key-0'));
});

test('expired not-cacheable keys are dropped first', (t) => {
    const now = { value: 1_000 };
    const cache = new GeminiContextCache({
        now: () => now.value,
        log: { warn: () => {}, info: () => {}, debug: () => {} },
        maxEntries: 3,
        uncacheableMs: 10,
    });
    cache.markUncacheable('old-1', 'test');
    cache.markUncacheable('old-2', 'test');
    now.value += 100; // both expired
    cache.markUncacheable('live-1', 'test');
    cache.markUncacheable('live-2', 'test');
    t.deepEqual([...cache.uncacheable.keys()].sort(), ['live-1', 'live-2']);
});
