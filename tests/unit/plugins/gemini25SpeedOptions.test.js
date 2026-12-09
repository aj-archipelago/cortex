// Gemini 2.5 request options used by Orbit's run_workspace_prompt calls:
// reasoningEffort -> thinkingBudget, responseMimeType, and Vertex explicit
// context caching (lib/geminiContextCache.js). No network: HTTP is mocked.
import test from 'ava';
import Gemini15ChatPlugin from '../../../server/plugins/gemini15ChatPlugin.js';
import Gemini15VisionPlugin from '../../../server/plugins/gemini15VisionPlugin.js';
import Gemini25ImagePlugin from '../../../server/plugins/gemini25ImagePlugin.js';
import Gemini3ReasoningVisionPlugin from '../../../server/plugins/gemini3ReasoningVisionPlugin.js';
import CortexRequest from '../../../lib/cortexRequest.js';
import logger from '../../../lib/logger.js';
import {
    GeminiContextCache,
    parseVertexModelEndpoint,
    splitCacheablePrefix,
    buildCachedGenerateBody,
} from '../../../lib/geminiContextCache.js';
import runWorkspacePrompt from '../../../pathways/system/workspaces/run_workspace_prompt.js';

const FLASH_URL = 'https://us-central1-aiplatform.googleapis.com/v1/projects/example-gcp-project/locations/us-central1/publishers/google/models/gemini-2.5-flash';
const PRO_URL = 'https://us-central1-aiplatform.googleapis.com/v1/projects/example-gcp-project/locations/us-central1/publishers/google/models/gemini-2.5-pro';
const GLOBAL_URL = 'https://aiplatform.googleapis.com/v1/projects/example-gcp-project/locations/global/publishers/google/models/gemini-2.5-flash';
const GEMINI3_URL = 'https://aiplatform.googleapis.com/v1/projects/example-gcp-project/locations/global/publishers/google/models/gemini-3-flash-preview';
const CACHE_NAME = 'projects/123/locations/us-central1/cachedContents/456';
const SAFETY = [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' }];

const modelFor = (url, extra = {}) => ({
    name: 'gemini-flash-25-vision',
    type: 'GEMINI-1.5-VISION',
    maxTokenLength: 1048576,
    maxReturnTokens: 65535,
    supportsStreaming: true,
    endpoints: [{ name: 'USC1', url }],
    ...extra,
});

const pathway = { name: 'run_workspace_prompt', prompt: 'unused', toolCallback: () => {} };

// Orbit's chat: rules, the PDF turn, the acknowledgement, history, question.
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
    { role: 'user', content: 'Earlier question' },
    { role: 'assistant', content: 'Earlier answer' },
    { role: 'user', content: question },
]);

const createPlugin = (PluginClass = Gemini15VisionPlugin, url = FLASH_URL, messages = orbitMessages(), modelExtra = {}) => {
    const plugin = new PluginClass(pathway, modelFor(url, modelExtra));
    plugin.getCompiledPrompt = () => ({ modelPromptMessages: messages, tokenLength: 100 });
    plugin.config = { get: (key) => (key === 'gcpAuthTokenHelper' ? { getAccessToken: async () => 'test-token' } : undefined) };
    return plugin;
};

const createCortexRequest = (url = FLASH_URL) => new CortexRequest({
    pathwayResolver: { pathway: { name: 'run_workspace_prompt', geminiSafetySettings: SAFETY } },
    selectedEndpoint: { name: 'USC1', url },
    url,
});

const snapshot = (request) => ({ url: request.url, data: JSON.parse(JSON.stringify(request.data)) });

const okResponse = (text = '{"answer":"Readers aged 18-34"}', usage = { promptTokenCount: 120010, cachedContentTokenCount: 120000 }) => ({
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: usage,
});

// Sends the raw provider body through the plugin's real parseResponse, as
// modelPlugin.executeRequest does.
const stubGenerate = (plugin, handler) => {
    const calls = [];
    plugin.executeRequest = async (request) => {
        const call = snapshot(request);
        calls.push(call);
        const body = await handler(call, calls.length);
        return plugin.parseResponse(body);
    };
    return calls;
};

// Extensions fail unless a test passes `patchHandler`, so no test reaches the network.
const cacheWithPost = (handler, clock = { now: 1_000_000 }, patchHandler = () => { throw new Error('no extension in this test'); }) => {
    const posts = [];
    const patches = [];
    const cache = new GeminiContextCache({
        now: () => clock.now,
        log: { warn: () => {}, info: () => {}, debug: () => {} },
        post: async (url, body, options) => {
            posts.push({ url, body: JSON.parse(JSON.stringify(body)), options });
            return handler(url, body, posts.length);
        },
        patch: async (url, body, options) => {
            patches.push({ url, body: JSON.parse(JSON.stringify(body)), options });
            return patchHandler(url, body, patches.length);
        },
    });
    return { cache, posts, patches, clock };
};

const created = (clock, ttlMs = 900_000) => ({
    data: { name: CACHE_NAME, expireTime: new Date(clock.now + ttlMs).toISOString() },
});

const execute = (plugin, parameters, cortexRequest = createCortexRequest()) =>
    plugin.execute('', { stream: false, ...parameters }, { prompt: '' }, cortexRequest);

// Tests that capture log lines are serial: ava runs them before the concurrent ones.
const captureInfo = () => {
    const lines = [];
    const original = logger.info;
    logger.info = (message, ...rest) => {
        if (String(message).includes('[gemini context cache]')) lines.push(String(message));
        return original.call(logger, message, ...rest);
    };
    return { lines, restore: () => { logger.info = original; } };
};

// ===== run_workspace_prompt contract =====

test('run_workspace_prompt exposes responseMimeType, mediaResolution and contextCache input parameters', t => {
    t.is(runWorkspacePrompt.inputParameters.responseMimeType, '');
    t.is(runWorkspacePrompt.inputParameters.mediaResolution, '');
    t.is(runWorkspacePrompt.inputParameters.contextCache, false);
    t.is(runWorkspacePrompt.inputParameters.reasoningEffort, '');
});

// ===== reasoningEffort -> thinkingBudget =====

for (const effort of ['none', 'minimal', 'NONE', ' none ']) {
    test(`Gemini 2.5 Flash maps reasoningEffort "${effort}" to thinkingBudget 0`, t => {
        const params = createPlugin().getRequestParameters('', { reasoningEffort: effort }, { prompt: '' });
        t.deepEqual(params.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    });
}

// sys_entity_agent defaults to `low`: it must keep dynamic thinking.
for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    test(`by default reasoningEffort ${effort} keeps Gemini 2.5 dynamic thinking`, t => {
        const params = createPlugin().getRequestParameters('', { reasoningEffort: effort }, { prompt: '' });
        t.false('thinkingConfig' in params.generationConfig);
    });
}

test('empty reasoningEffort leaves Gemini 2.5 dynamic thinking unchanged', t => {
    const params = createPlugin().getRequestParameters('', { reasoningEffort: '' }, { prompt: '' });
    t.false('thinkingConfig' in params.generationConfig);
    const withoutParam = createPlugin().getRequestParameters('', {}, { prompt: '' });
    t.false('thinkingConfig' in withoutParam.generationConfig);
});

test('unknown reasoningEffort leaves Gemini 2.5 thinking unchanged', t => {
    const params = createPlugin().getRequestParameters('', { reasoningEffort: 'turbo' }, { prompt: '' });
    t.false('thinkingConfig' in params.generationConfig);
});

test('Gemini 2.5 Pro clamps a zero thinking budget to its 128-token minimum', t => {
    const none = createPlugin(Gemini15VisionPlugin, PRO_URL).getRequestParameters('', { reasoningEffort: 'none' }, { prompt: '' });
    t.deepEqual(none.generationConfig.thinkingConfig, { thinkingBudget: 128 });
    const low = createPlugin(Gemini15VisionPlugin, PRO_URL).getRequestParameters('', { reasoningEffort: 'low' }, { prompt: '' });
    t.false('thinkingConfig' in low.generationConfig);
});

test('the chat plugin applies the same thinking budget mapping', t => {
    const messages = [{ role: 'user', content: 'Hello' }];
    const params = createPlugin(Gemini15ChatPlugin, FLASH_URL, messages).getRequestParameters('', { reasoningEffort: 'none' }, { prompt: '' });
    t.deepEqual(params.generationConfig.thinkingConfig, { thinkingBudget: 0 });
});

test('a configured thinkingBudgetMap overrides the default budgets', t => {
    const map = { none: 0, low: 1024, medium: 8192, high: 24576 };
    const budgetFor = (effort, url = FLASH_URL) => createPlugin(Gemini15VisionPlugin, url, orbitMessages(), { thinkingBudgetMap: map })
        .getRequestParameters('', { reasoningEffort: effort }, { prompt: '' }).generationConfig.thinkingConfig;
    t.deepEqual(budgetFor('low'), { thinkingBudget: 1024 });
    t.deepEqual(budgetFor('medium'), { thinkingBudget: 8192 });
    t.deepEqual(budgetFor('high'), { thinkingBudget: 24576 });
    t.deepEqual(budgetFor('xhigh'), { thinkingBudget: 24576 }, 'nearest lower configured level');
    t.deepEqual(budgetFor('none'), { thinkingBudget: 0 });
    t.deepEqual(budgetFor('none', PRO_URL), { thinkingBudget: 128 }, 'Pro clamp still applies');
    t.is(budgetFor('turbo'), undefined);
});

test('Gemini 3 keeps thinkingLevel and gets no thinkingBudget', t => {
    const messages = [{ role: 'user', content: 'Hello' }];
    const plugin = createPlugin(Gemini3ReasoningVisionPlugin, GEMINI3_URL, messages);
    const params = plugin.getRequestParameters('', { reasoningEffort: 'none' }, { prompt: '' }, { pathway: {} });
    t.is(params.generationConfig.thinkingConfig.thinkingBudget, undefined);
    t.is(params.generationConfig.thinkingConfig.thinkingLevel, 'low'); // unchanged Gemini 3 default map: none -> low
});

test('the Gemini 2.5 image plugin gets no thinkingBudget', t => {
    const messages = [{ role: 'user', content: 'Draw a cat' }];
    const plugin = createPlugin(Gemini25ImagePlugin, GLOBAL_URL.replace('gemini-2.5-flash', 'gemini-2.5-flash-image'), messages);
    const params = plugin.getRequestParameters('', { reasoningEffort: 'none' }, { prompt: '' }, { pathway: {} });
    t.is(params.generationConfig.thinkingConfig, undefined);
});

// ===== responseMimeType =====

test('responseMimeType application/json is passed to generationConfig', t => {
    const params = createPlugin().getRequestParameters('', { responseMimeType: 'application/json' }, { prompt: '' });
    t.is(params.generationConfig.responseMimeType, 'application/json');
    const chat = createPlugin(Gemini15ChatPlugin, FLASH_URL, [{ role: 'user', content: 'Hi' }])
        .getRequestParameters('', { responseMimeType: 'text/plain' }, { prompt: '' });
    t.is(chat.generationConfig.responseMimeType, 'text/plain');
});

test('empty or unsupported responseMimeType leaves generationConfig unchanged', t => {
    for (const value of ['', undefined, 'text/html']) {
        const params = createPlugin().getRequestParameters('', { responseMimeType: value }, { prompt: '' });
        t.false('responseMimeType' in params.generationConfig, String(value));
    }
});

// ===== mediaResolution =====

for (const [value, expected] of [['low', 'MEDIA_RESOLUTION_LOW'], [' Medium ', 'MEDIA_RESOLUTION_MEDIUM'], ['HIGH', 'MEDIA_RESOLUTION_HIGH'], ['MEDIA_RESOLUTION_LOW', 'MEDIA_RESOLUTION_LOW'], ['media_resolution_high', 'MEDIA_RESOLUTION_HIGH']]) {
    test(`mediaResolution "${value}" sets generationConfig.mediaResolution ${expected} on Gemini 2.5`, t => {
        const params = createPlugin().getRequestParameters('', { mediaResolution: value }, { prompt: '' });
        t.is(params.generationConfig.mediaResolution, expected);
    });
}

test('empty or unknown mediaResolution leaves generationConfig unchanged', t => {
    for (const value of ['', undefined, 'ultra', 'MEDIA_RESOLUTION_UNSPECIFIED', 'MEDIA_RESOLUTION_']) {
        const params = createPlugin().getRequestParameters('', { mediaResolution: value }, { prompt: '' });
        t.false('mediaResolution' in params.generationConfig, String(value));
    }
});

test('a different mediaResolution does not reuse a cache built for another', async t => {
    const { cache, posts } = cacheWithPost(() => created({ now: 1_000_000 }));
    const run = (mediaResolution) => runCached(cache, { parameters: { mediaResolution } });
    await run('low');
    await cache.waitForPendingCreations();
    const low = await run('low');
    t.is(low.calls[0].data.cachedContent, CACHE_NAME);
    t.is(low.calls[0].data.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
    const unset = await run('');
    t.false('cachedContent' in unset.calls[0].data, 'no resolution is a separate cache');
    t.is(posts.length, 2);
});

test('a JSON response still comes back as the text Cortex returns today', async t => {
    const json = '{"answer":"Readers aged 18-34","sources":[3,7]}';
    const plugin = createPlugin();
    const calls = stubGenerate(plugin, () => okResponse(json));
    const result = await execute(plugin, { responseMimeType: 'application/json', reasoningEffort: 'none' });
    t.is(calls[0].data.generationConfig.responseMimeType, 'application/json');
    t.is(String(result), json);
    t.deepEqual(JSON.parse(String(result)), JSON.parse(json));
    t.is(createPlugin(Gemini15ChatPlugin).parseResponse(okResponse(json)), json);
});

// ===== Endpoint parsing and the prefix rule =====

test('parseVertexModelEndpoint handles regional and global hosts', t => {
    t.like(parseVertexModelEndpoint(FLASH_URL), {
        host: 'us-central1-aiplatform.googleapis.com',
        location: 'us-central1',
        model: 'gemini-2.5-flash',
        modelPath: 'projects/example-gcp-project/locations/us-central1/publishers/google/models/gemini-2.5-flash',
        cachedContentsUrl: 'https://us-central1-aiplatform.googleapis.com/v1/projects/example-gcp-project/locations/us-central1/cachedContents',
    });
    t.like(parseVertexModelEndpoint(GLOBAL_URL), {
        host: 'aiplatform.googleapis.com',
        location: 'global',
        modelPath: 'projects/example-gcp-project/locations/global/publishers/google/models/gemini-2.5-flash',
        cachedContentsUrl: 'https://aiplatform.googleapis.com/v1/projects/example-gcp-project/locations/global/cachedContents',
    });
    t.is(parseVertexModelEndpoint('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash'), null);
    t.is(parseVertexModelEndpoint(undefined), null);
});

test('the prefix rule caches the system instruction, the file turn and its acknowledgement', t => {
    const body = createPlugin().getRequestParameters('', {}, { prompt: '' });
    const split = splitCacheablePrefix(body);
    t.truthy(split);
    t.is(split.prefix.length, 2);
    t.is(split.prefix[0].role, 'user');
    t.deepEqual(split.prefix[0].parts[0], { fileData: { mimeType: 'application/pdf', fileUri: 'gs://orbit-guides/guide.pdf' } });
    t.is(split.prefix[1].role, 'model');
    t.deepEqual(split.rest.map(content => content.role), ['user', 'model', 'user']);
    t.is(split.rest.at(-1).parts[0].text, 'What is the target audience?');
});

test('the prefix rule accepts inlineData and refuses shapes it does not cover', t => {
    const user = { role: 'user', parts: [{ text: 'q' }] };
    const model = { role: 'model', parts: [{ text: 'a' }] };
    const inline = { role: 'user', parts: [{ inlineData: { mimeType: 'application/pdf', data: 'AAAA' } }] };
    t.truthy(splitCacheablePrefix({ contents: [inline, model, user] }));
    t.is(splitCacheablePrefix({ contents: [user, model, user] }), null, 'no file part');
    t.is(splitCacheablePrefix({ contents: [user, model, inline] }), null, 'file only in the last turn');
    t.is(splitCacheablePrefix({ contents: [inline, model] }), null, 'nothing after the prefix');
    t.is(splitCacheablePrefix({ contents: [inline, model, user], tools: [{ functionDeclarations: [{ name: 'x' }] }] }), null, 'tools');
    t.is(splitCacheablePrefix({ contents: [inline, model, user], toolConfig: { functionCallingConfig: { mode: 'NONE' } } }), null, 'toolConfig');
    t.truthy(splitCacheablePrefix({ contents: [inline, model, user], tools: [] }), 'empty tools list');
});

test('the prefix rule refuses a prefix whose file part is an http(s) link', t => {
    const user = { role: 'user', parts: [{ text: 'q' }] };
    const model = { role: 'model', parts: [{ text: 'a' }] };
    const gcs = { role: 'user', parts: [{ fileData: { mimeType: 'application/pdf', fileUri: 'gs://orbit-guides/guide.pdf' } }] };
    const signed = { role: 'user', parts: [{ fileData: { mimeType: 'application/pdf', fileUri: 'https://storage.googleapis.com/orbit-guides/guide.pdf?X-Goog-Signature=abc' } }] };
    const mixed = { role: 'user', parts: [gcs.parts[0], signed.parts[0]] };
    t.truthy(splitCacheablePrefix({ contents: [gcs, model, user] }));
    t.is(splitCacheablePrefix({ contents: [signed, model, user] }), null);
    t.is(splitCacheablePrefix({ contents: [mixed, model, user] }), null);
    t.truthy(splitCacheablePrefix({ contents: [gcs, model, signed] }), 'links after the prefix are not cached and do not matter');
});

test('the cached body omits systemInstruction, tools and toolConfig', t => {
    const body = buildCachedGenerateBody(
        { contents: [1, 2, 3], systemInstruction: { parts: [] }, tools: [{}], toolConfig: {}, generationConfig: { temperature: 0.7 }, safetySettings: SAFETY },
        [3],
        CACHE_NAME,
    );
    t.deepEqual(body, { contents: [3], cachedContent: CACHE_NAME, generationConfig: { temperature: 0.7 }, safetySettings: SAFETY });
});

// ===== Context cache execution =====

// Sends one request through a fresh plugin sharing `cache`.
const runCached = async (cache, { question, stream = false, handler = () => okResponse(), parameters = {} } = {}) => {
    const plugin = createPlugin(Gemini15VisionPlugin, FLASH_URL, orbitMessages(question));
    plugin.geminiContextCache = cache;
    const calls = stubGenerate(plugin, handler);
    const result = await execute(plugin, { contextCache: true, stream, ...parameters });
    return { plugin, calls, result };
};

// A first request starts the creation; wait for it so later requests reuse it.
const warm = async (cache) => {
    const first = await runCached(cache, { question: 'Warm-up question' });
    await cache.waitForPendingCreations();
    return first;
};

test.serial('a cache miss sends the request uncached at once and creates the cache in the background', async t => {
    const { cache, posts } = cacheWithPost(() => created({ now: 1_000_000 }));
    const info = captureInfo();
    let first;
    let second;
    try {
        first = await runCached(cache, { parameters: { reasoningEffort: 'none', responseMimeType: 'application/json' } });
        t.is(posts.length, 1, 'creation started');
        t.is(first.calls.length, 1);
        t.false('cachedContent' in first.calls[0].data, 'the first request did not wait for the cache');
        t.truthy(first.calls[0].data.systemInstruction);
        t.is(first.calls[0].data.contents.length, 5);
        t.is(String(first.result), '{"answer":"Readers aged 18-34"}');

        await cache.waitForPendingCreations();
        second = await runCached(cache, { question: 'Second question', parameters: { reasoningEffort: 'none', responseMimeType: 'application/json' } });
    } finally {
        info.restore();
    }

    t.is(posts[0].url, 'https://us-central1-aiplatform.googleapis.com/v1/projects/example-gcp-project/locations/us-central1/cachedContents');
    t.is(posts[0].options.headers.Authorization, 'Bearer test-token');
    t.is(posts[0].body.model, 'projects/example-gcp-project/locations/us-central1/publishers/google/models/gemini-2.5-flash');
    t.is(posts[0].body.ttl, '900s');
    t.deepEqual(posts[0].body.systemInstruction, { role: 'user', parts: [{ text: 'Answer only from the guide.' }] });
    t.is(posts[0].body.contents.length, 2);
    t.truthy(posts[0].body.contents[0].parts[0].fileData);

    t.is(posts.length, 1, 'the second request created nothing');
    const sent = second.calls[0];
    t.is(sent.url, `${FLASH_URL}:generateContent`);
    t.is(sent.data.cachedContent, CACHE_NAME);
    t.false('systemInstruction' in sent.data);
    t.false('tools' in sent.data);
    t.false('toolConfig' in sent.data);
    t.deepEqual(sent.data.contents.map(content => content.role), ['user', 'model', 'user']);
    t.is(sent.data.contents.at(-1).parts[0].text, 'Second question');
    t.deepEqual(sent.data.generationConfig.thinkingConfig, { thinkingBudget: 0 });
    t.is(sent.data.generationConfig.responseMimeType, 'application/json');
    t.deepEqual(sent.data.safetySettings, SAFETY);
    t.deepEqual(info.lines, [`[gemini context cache] reused ${CACHE_NAME} cachedContentTokenCount=120000 promptTokenCount=120010`]);
});

test('a request that arrives while creation is pending goes uncached and creates nothing', async t => {
    const clock = { now: 1_000_000 };
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const { cache, posts } = cacheWithPost(async () => {
        await gate;
        return created(clock);
    }, clock);

    const first = await runCached(cache, { question: 'One' });
    const second = await runCached(cache, { question: 'Two' });
    t.is(posts.length, 1);
    t.false('cachedContent' in first.calls[0].data);
    t.false('cachedContent' in second.calls[0].data);

    release();
    await cache.waitForPendingCreations();
    const third = await runCached(cache, { question: 'Three' });
    t.is(posts.length, 1);
    t.is(third.calls[0].data.cachedContent, CACHE_NAME);
});

test('contextCache false sends the normal request and creates nothing', async t => {
    const { cache, posts } = cacheWithPost(() => { throw new Error('should not be called'); });
    const plugin = createPlugin();
    plugin.geminiContextCache = cache;
    const calls = stubGenerate(plugin, () => okResponse());
    await execute(plugin, { contextCache: false });
    t.is(posts.length, 0);
    t.truthy(calls[0].data.systemInstruction);
    t.is(calls[0].data.contents.length, 5);
    t.false('cachedContent' in calls[0].data);
});

test('an uncacheable shape is sent normally without creating a cache', async t => {
    const { cache, posts } = cacheWithPost(() => created({ now: 1_000_000 }));
    const messages = [
        { role: 'system', content: 'rules' },
        { role: 'user', content: 'No file here' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'question' },
    ];
    const plugin = createPlugin(Gemini15VisionPlugin, FLASH_URL, messages);
    plugin.geminiContextCache = cache;
    const calls = stubGenerate(plugin, () => okResponse());
    await execute(plugin, { contextCache: true });
    t.is(posts.length, 0);
    t.false('cachedContent' in calls[0].data);
    t.truthy(calls[0].data.systemInstruction);
});

test('a guide sent as a signed https link is never cached', async t => {
    const { cache, posts } = cacheWithPost(() => created({ now: 1_000_000 }));
    const messages = orbitMessages();
    messages[1] = {
        role: 'user',
        content: [
            JSON.stringify({ type: 'image_url', url: 'https://storage.googleapis.com/orbit-guides/guide.pdf?X-Goog-Signature=abc123' }),
            'This is the Audience Development Guide.',
        ],
    };
    for (let i = 0; i < 2; i++) {
        const plugin = createPlugin(Gemini15VisionPlugin, FLASH_URL, messages);
        plugin.geminiContextCache = cache;
        const calls = stubGenerate(plugin, () => okResponse());
        await execute(plugin, { contextCache: true });
        t.true(calls[0].data.contents[0].parts[0].fileData.fileUri.startsWith('https://'));
        t.false('cachedContent' in calls[0].data);
        t.truthy(calls[0].data.systemInstruction);
    }
    await cache.waitForPendingCreations();
    t.is(posts.length, 0);
});

test('a request with tools is never cached', async t => {
    const { cache, posts } = cacheWithPost(() => created({ now: 1_000_000 }));
    const plugin = createPlugin();
    plugin.geminiContextCache = cache;
    const calls = stubGenerate(plugin, () => okResponse());
    const tools = [{ type: 'function', function: { name: 'lookup', description: 'Look up', parameters: { type: 'object', properties: {} } } }];
    await execute(plugin, { contextCache: true, tools });
    t.is(posts.length, 0);
    t.truthy(calls[0].data.tools);
    t.false('cachedContent' in calls[0].data);
});

test('a cache is reused within its TTL and replaced 60 seconds before expiry', async t => {
    const clock = { now: 1_000_000 };
    const { cache, posts } = cacheWithPost((url, body, count) => ({
        data: { name: `${CACHE_NAME}-${count}`, expireTime: new Date(clock.now + 900_000).toISOString() },
    }), clock);

    await warm(cache);
    t.is(posts.length, 1);
    clock.now += 600_000;
    const reused = await runCached(cache, { question: 'Ten minutes later' });
    t.is(reused.calls[0].data.cachedContent, `${CACHE_NAME}-1`);
    t.is(posts.length, 1);

    clock.now += 250_000; // 850s after creation: inside the 60s margin
    const replacing = await runCached(cache, { question: 'Inside the margin' });
    t.false('cachedContent' in replacing.calls[0].data, 'sent uncached while the new cache is created');
    t.is(posts.length, 2);
    await cache.waitForPendingCreations();
    const replaced = await runCached(cache, { question: 'After replacement' });
    t.is(replaced.calls[0].data.cachedContent, `${CACHE_NAME}-2`);
});

test('a cache in use is extended once it has less than half its TTL left, and keeps being used', async t => {
    const clock = { now: 1_000_000 };
    const { cache, posts, patches } = cacheWithPost(
        () => created(clock),
        clock,
        () => ({ data: { name: CACHE_NAME, expireTime: new Date(clock.now + 900_000).toISOString() } }),
    );

    await warm(cache);
    clock.now += 300_000; // 600s left: more than half, no extension
    await runCached(cache, { question: 'Five minutes later' });
    await cache.waitForPendingCreations();
    t.is(patches.length, 0);

    clock.now += 300_000; // 300s left: less than half
    const first = runCached(cache, { question: 'Ten minutes later' });
    const second = runCached(cache, { question: 'At the same moment' });
    const [ten, same] = await Promise.all([first, second]);
    t.is(ten.calls[0].data.cachedContent, CACHE_NAME, 'the request did not wait for the extension');
    t.is(same.calls[0].data.cachedContent, CACHE_NAME);
    await cache.waitForPendingCreations();
    t.is(patches.length, 1, 'one extension for two requests');
    t.is(patches[0].url, `https://us-central1-aiplatform.googleapis.com/v1/${CACHE_NAME}`);
    t.deepEqual(patches[0].body, { ttl: '900s' });
    t.is(patches[0].options.headers.Authorization, 'Bearer test-token');

    clock.now += 600_000; // 1,200s after creation: past the original expiry
    const later = await runCached(cache, { question: 'Twenty minutes in' });
    t.is(later.calls[0].data.cachedContent, CACHE_NAME, 'still cached after the original expiry');
    t.is(posts.length, 1, 'no new cache was created');
});

test('an extension that finds the cache gone drops it, and the next request creates a new one', async t => {
    const clock = { now: 1_000_000 };
    const gone = Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, data: { error: { status: 'NOT_FOUND' } } } });
    const { cache, posts, patches } = cacheWithPost(() => created(clock), clock, () => { throw gone; });

    await warm(cache);
    clock.now += 600_000;
    const used = await runCached(cache, { question: 'Ten minutes later' });
    t.is(used.calls[0].data.cachedContent, CACHE_NAME);
    await cache.waitForPendingCreations();
    t.is(patches.length, 1);

    const next = await runCached(cache, { question: 'Right after' });
    t.false('cachedContent' in next.calls[0].data, 'the dropped cache is not used');
    t.is(posts.length, 2, 'a new cache is being created');
});

test('a failed extension is not retried and the cache is used until it expires', async t => {
    const clock = { now: 1_000_000 };
    const { cache, posts, patches } = cacheWithPost(() => created(clock), clock, () => { throw new Error('503 unavailable'); });

    await warm(cache);
    clock.now += 600_000;
    await runCached(cache, { question: 'Ten minutes later' });
    await cache.waitForPendingCreations();
    clock.now += 100_000;
    const stillCached = await runCached(cache, { question: 'Later still' });
    await cache.waitForPendingCreations();
    t.is(stillCached.calls[0].data.cachedContent, CACHE_NAME);
    t.is(patches.length, 1, 'no second extension attempt');
    t.is(posts.length, 1);
});

test('a failed background creation is handled, marks the key not cacheable for 15 minutes and logs once', async t => {
    const clock = { now: 1_000_000 };
    const warnings = [];
    const posts = [];
    const cache = new GeminiContextCache({
        now: () => clock.now,
        log: { warn: (message) => warnings.push(message), info: () => {}, debug: () => {} },
        post: async (url, body) => {
            posts.push(body);
            const error = new Error('Request failed with status code 400');
            error.response = { status: 400, data: { error: { code: 400, message: 'The cached content is of 1500 tokens. The minimum token count to start caching is 2048.', status: 'INVALID_ARGUMENT' } } };
            throw error;
        },
    });

    const first = await runCached(cache);
    t.is(posts.length, 1);
    t.false('cachedContent' in first.calls[0].data);
    t.truthy(first.calls[0].data.systemInstruction);
    t.is(first.calls[0].data.contents.length, 5);
    t.is(String(first.result), '{"answer":"Readers aged 18-34"}');
    await cache.waitForPendingCreations();
    t.is(cache.inflight.size, 0);
    t.is(cache.uncacheable.size, 1);
    t.is(warnings.length, 1);
    t.true(warnings[0].includes('minimum token count'));

    clock.now += 14 * 60_000;
    const blocked = await runCached(cache);
    await cache.waitForPendingCreations();
    t.false('cachedContent' in blocked.calls[0].data);
    t.is(posts.length, 1, 'still marked not cacheable');
    t.is(warnings.length, 1, 'logged once');

    clock.now += 2 * 60_000;
    await runCached(cache);
    await cache.waitForPendingCreations();
    t.is(posts.length, 2, 'tried again after 15 minutes');
});

test('a background creation that rejects with a non-Error, or whose logger throws, is still handled', async t => {
    const throwing = new GeminiContextCache({
        log: { warn: () => { throw new Error('logger down'); }, info: () => {}, debug: () => {} },
        post: () => Promise.reject('socket hang up'),
    });
    const target = parseVertexModelEndpoint(FLASH_URL);
    const prefix = [{ role: 'user', parts: [{ fileData: { fileUri: 'gs://b/f.pdf', mimeType: 'application/pdf' } }] }, { role: 'model', parts: [{ text: 'ok' }] }];
    t.is(throwing.acquire({ target, systemInstruction: null, prefix, authToken: 't' }), null);
    await throwing.waitForPendingCreations();
    t.is(throwing.uncacheable.size, 1);
    t.is(throwing.inflight.size, 0);
    t.is(throwing.entries.size, 0);
});

test('a cache that is gone is dropped and the request retried once uncached', async t => {
    const clock = { now: 1_000_000 };
    const { cache, posts } = cacheWithPost(() => created(clock), clock);
    await warm(cache);

    const gone = await runCached(cache, {
        question: 'After expiry',
        handler: (call) => {
            if (call.data.cachedContent) {
                throw new Error(`Execution failed for run_workspace_prompt: CachedContent not found (or permission denied): ${CACHE_NAME}`);
            }
            return okResponse('uncached answer');
        },
    });
    t.is(gone.calls.length, 2);
    t.is(gone.calls[0].data.cachedContent, CACHE_NAME);
    t.false('cachedContent' in gone.calls[1].data);
    t.truthy(gone.calls[1].data.systemInstruction);
    t.is(gone.calls[1].data.contents.length, 5);
    t.is(String(gone.result), 'uncached answer');
    t.is(cache.entries.size, 0);

    // The next question starts a fresh cache; the one after uses it.
    const next = await runCached(cache, { question: 'Next' });
    t.false('cachedContent' in next.calls[0].data);
    t.is(posts.length, 2);
    await cache.waitForPendingCreations();
    const after = await runCached(cache, { question: 'After' });
    t.is(after.calls[0].data.cachedContent, CACHE_NAME);
});

test('an unrelated failure of the cached request is not retried', async t => {
    const { cache } = cacheWithPost(() => created({ now: 1_000_000 }));
    await warm(cache);
    const plugin = createPlugin();
    plugin.geminiContextCache = cache;
    const calls = stubGenerate(plugin, () => { throw new Error('Execution failed for run_workspace_prompt: timeout of 600000ms exceeded'); });
    await t.throwsAsync(() => execute(plugin, { contextCache: true }), { message: /timeout/ });
    t.is(calls.length, 1);
    t.is(calls[0].data.cachedContent, CACHE_NAME);
    t.is(cache.entries.size, 1, 'the cache entry is kept');
});

test('a retry on another endpoint drops the cache from the request body', async t => {
    const { cache } = cacheWithPost(() => created({ now: 1_000_000 }));
    await warm(cache);
    const plugin = createPlugin();
    plugin.geminiContextCache = cache;
    const cortexRequest = createCortexRequest();
    plugin.executeRequest = async (request) => {
        t.is(request.data.cachedContent, CACHE_NAME);
        // What requestExecutor does when it fails over to another endpoint.
        request.selectedEndpoint = { name: 'EUW4', url: FLASH_URL.replaceAll('us-central1', 'europe-west4') };
        request.initRequest();
        return plugin.parseResponse(okResponse(JSON.stringify(request.data)));
    };
    const result = await execute(plugin, { contextCache: true }, cortexRequest);
    const failoverBody = JSON.parse(String(result));
    t.false('cachedContent' in failoverBody);
    t.truthy(failoverBody.systemInstruction);
    t.is(failoverBody.contents.length, 5);
});

test.serial('the streaming path uses streamGenerateContent with the cache and logs usage', async t => {
    const { cache } = cacheWithPost(() => created({ now: 1_000_000 }));
    await warm(cache);
    const plugin = createPlugin();
    plugin.geminiContextCache = cache;
    const calls = [];
    plugin.executeRequest = async (request) => {
        calls.push(snapshot(request));
        return 'stream';
    };
    const info = captureInfo();
    try {
        const result = await execute(plugin, { contextCache: true, stream: true });
        t.is(result, 'stream');
        t.is(calls[0].url, `${FLASH_URL}:streamGenerateContent?alt=sse`);
        t.is(calls[0].data.cachedContent, CACHE_NAME);
        t.deepEqual(info.lines, []);

        const progress = {};
        plugin.processStreamEvent({ data: JSON.stringify({ responseId: 'r1', candidates: [{ content: { parts: [{ text: 'Hel' }] } }], usageMetadata: { promptTokenCount: 10 } }) }, progress);
        plugin.processStreamEvent({ data: JSON.stringify({ responseId: 'r1', candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 120010, cachedContentTokenCount: 120000 } }) }, progress);
    } finally {
        info.restore();
    }
    t.deepEqual(info.lines, [`[gemini context cache] reused ${CACHE_NAME} cachedContentTokenCount=120000 promptTokenCount=120010`]);
});

test('image plugins do not use explicit context caching; the Gemini 3 reasoning plugin does', t => {
    t.true(createPlugin().supportsExplicitContextCache());
    t.true(createPlugin(Gemini15ChatPlugin).supportsExplicitContextCache());
    t.false(createPlugin(Gemini25ImagePlugin).supportsExplicitContextCache());
    t.true(createPlugin(Gemini3ReasoningVisionPlugin, GEMINI3_URL).supportsExplicitContextCache());
});
