// Orbit's guide questions on Gemini 3.8 Flash (gemini-flash-38-vision,
// GEMINI-3-REASONING-VISION on the global endpoint): reasoningEffort ->
// thinkingLevel, responseMimeType, mediaResolution and Vertex explicit context
// caching. The model entry is read from config/default.json so the test follows
// the real configuration. No network: HTTP is mocked.
import test from 'ava';
import fs from 'fs';
import Gemini3ReasoningVisionPlugin from '../../../server/plugins/gemini3ReasoningVisionPlugin.js';
import Gemini3ImagePlugin from '../../../server/plugins/gemini3ImagePlugin.js';
import Gemini25ImagePlugin from '../../../server/plugins/gemini25ImagePlugin.js';
import CortexRequest from '../../../lib/cortexRequest.js';
import { GeminiContextCache, parseVertexModelEndpoint } from '../../../lib/geminiContextCache.js';

const configPath = new URL('../../../config/default.example.json', import.meta.url);
const models = JSON.parse(fs.readFileSync(configPath, 'utf8')).models;
const FLASH_38 = {
    name: 'gemini-flash-38-vision',
    ...models['gemini-flash-38-vision'],
    endpoints: models['gemini-flash-38-vision'].endpoints.map(ep => ({
        ...ep,
        url: ep.url.replace('{{GCP_PROJECT_ID}}', 'example-gcp-project'),
    })),
};
const FLASH_38_URL = FLASH_38.endpoints[0].url;
const GLOBAL_CACHED_CONTENTS = 'https://aiplatform.googleapis.com/v1/projects/example-gcp-project/locations/global/cachedContents';
const CACHE_NAME = 'projects/123/locations/global/cachedContents/789';
const SAFETY = [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' }];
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

const orbitParameters = { reasoningEffort: 'none', responseMimeType: 'application/json', mediaResolution: 'low' };

const createPlugin = (PluginClass = Gemini3ReasoningVisionPlugin, model = FLASH_38, messages = orbitMessages()) => {
    const plugin = new PluginClass(pathway, model);
    plugin.getCompiledPrompt = () => ({ modelPromptMessages: messages, tokenLength: 100 });
    plugin.config = { get: (key) => (key === 'gcpAuthTokenHelper' ? { getAccessToken: async () => 'test-token' } : undefined) };
    return plugin;
};

const createCortexRequest = () => new CortexRequest({
    pathwayResolver: { pathway: { name: 'run_workspace_prompt', geminiSafetySettings: SAFETY } },
    selectedEndpoint: FLASH_38.endpoints[0],
    url: FLASH_38_URL,
});

const okResponse = (text = '{"answer":"Readers aged 18-34"}') => ({
    candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 60010, cachedContentTokenCount: 60000 },
});

const createCache = (clock) => {
    const posts = [];
    const patches = [];
    const cache = new GeminiContextCache({
        now: () => clock.now,
        log: { warn: () => {}, info: () => {}, debug: () => {} },
        post: async (url, body, options) => {
            posts.push({ url, body: JSON.parse(JSON.stringify(body)), options });
            return { data: { name: CACHE_NAME, expireTime: new Date(clock.now + 900_000).toISOString() } };
        },
        patch: async (url, body, options) => {
            patches.push({ url, body: JSON.parse(JSON.stringify(body)), options });
            return { data: { name: CACHE_NAME, expireTime: new Date(clock.now + 900_000).toISOString() } };
        },
    });
    return { cache, posts, patches };
};

const ask = async (cache, question, parameters = orbitParameters) => {
    const plugin = createPlugin(Gemini3ReasoningVisionPlugin, FLASH_38, orbitMessages(question));
    plugin.geminiContextCache = cache;
    const calls = [];
    plugin.executeRequest = async (request) => {
        calls.push({ url: request.url, data: JSON.parse(JSON.stringify(request.data)) });
        return plugin.parseResponse(okResponse());
    };
    const result = await plugin.execute('', { stream: false, contextCache: true, ...parameters }, { prompt: '' }, createCortexRequest());
    return { calls, result };
};

test('the test reads the real gemini-flash-38-vision configuration', t => {
    t.is(FLASH_38.type, 'GEMINI-3-REASONING-VISION');
    t.is(FLASH_38_URL, 'https://aiplatform.googleapis.com/v1/projects/example-gcp-project/locations/global/publishers/google/models/gemini-3.8-flash');
    t.is(FLASH_38.reasoningEffortMap.none, 'low');
    t.deepEqual(FLASH_38.supportedThinkingLevels, ['low', 'medium', 'high']);
});

test('reasoningEffort none sends thinkingLevel low and no thinkingBudget on 3.8', t => {
    const params = createPlugin().getRequestParameters('', { reasoningEffort: 'none' }, { prompt: '' }, { pathway: {} });
    // includeThoughts: false is the Gemini 3 plugin's existing default.
    t.deepEqual(params.generationConfig.thinkingConfig, { thinkingLevel: 'low', includeThoughts: false });
    t.false('thinkingBudget' in params.generationConfig.thinkingConfig);
});

test('responseMimeType and mediaResolution reach generationConfig on 3.8', t => {
    const params = createPlugin().getRequestParameters('', orbitParameters, { prompt: '' }, { pathway: {} });
    t.is(params.generationConfig.responseMimeType, 'application/json');
    t.is(params.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
    const unset = createPlugin().getRequestParameters('', { mediaResolution: '' }, { prompt: '' }, { pathway: {} });
    t.false('mediaResolution' in unset.generationConfig);
});

test('the plain-text model turn in the prefix gets no thought signature', t => {
    const params = createPlugin().getRequestParameters('', orbitParameters, { prompt: '' }, { pathway: {} });
    t.deepEqual(params.contents[1], { role: 'model', parts: [{ text: 'Understood. I will answer from the guide.' }] });
    t.false(JSON.stringify(params.contents).includes('thoughtSignature'));
    t.false('tools' in params);
    t.false('toolConfig' in params);
});

test('the global endpoint resolves to the global cachedContents URL', t => {
    t.is(parseVertexModelEndpoint(FLASH_38_URL).cachedContentsUrl, GLOBAL_CACHED_CONTENTS);
    t.is(parseVertexModelEndpoint(FLASH_38_URL).modelPath, 'projects/example-gcp-project/locations/global/publishers/google/models/gemini-3.8-flash');
});

test('Orbit guide questions on 3.8 create a global cache, then send cachedContent with the rest', async t => {
    const clock = { now: 1_000_000 };
    const { cache, posts, patches } = createCache(clock);

    const first = await ask(cache, 'First question');
    t.is(first.calls.length, 1);
    t.false('cachedContent' in first.calls[0].data, 'the first request did not wait for the cache');
    t.truthy(first.calls[0].data.systemInstruction);
    t.is(first.calls[0].data.contents.length, 5);
    t.is(String(first.result), '{"answer":"Readers aged 18-34"}');
    t.is(posts.length, 1);
    t.is(posts[0].url, GLOBAL_CACHED_CONTENTS);
    t.is(posts[0].body.model, 'projects/example-gcp-project/locations/global/publishers/google/models/gemini-3.8-flash');
    t.is(posts[0].body.ttl, '900s');
    t.deepEqual(posts[0].body.systemInstruction, { role: 'user', parts: [{ text: 'Answer only from the guide.' }] });
    t.deepEqual(posts[0].body.contents.map(content => content.role), ['user', 'model']);
    t.deepEqual(posts[0].body.contents[0].parts[0], { fileData: { mimeType: 'application/pdf', fileUri: 'gs://orbit-guides/guide.pdf' } });

    await cache.waitForPendingCreations();
    const second = await ask(cache, 'Second question');
    const sent = second.calls[0];
    t.is(sent.url, `${FLASH_38_URL}:generateContent`);
    t.is(sent.data.cachedContent, CACHE_NAME);
    t.false('systemInstruction' in sent.data);
    t.false('tools' in sent.data);
    t.false('toolConfig' in sent.data);
    t.deepEqual(sent.data.contents.map(content => content.role), ['user', 'model', 'user']);
    t.is(sent.data.contents.at(-1).parts[0].text, 'Second question');
    t.deepEqual(sent.data.generationConfig.thinkingConfig, { thinkingLevel: 'low', includeThoughts: false });
    t.is(sent.data.generationConfig.responseMimeType, 'application/json');
    t.is(sent.data.generationConfig.mediaResolution, 'MEDIA_RESOLUTION_LOW');
    t.deepEqual(sent.data.safetySettings, SAFETY);
    t.is(posts.length, 1);

    clock.now += 500_000; // 400s left: less than half the TTL
    const third = await ask(cache, 'Third question');
    t.is(third.calls[0].data.cachedContent, CACHE_NAME);
    await cache.waitForPendingCreations();
    t.is(patches.length, 1);
    t.is(patches[0].url, `https://aiplatform.googleapis.com/v1/${CACHE_NAME}`);
    t.deepEqual(patches[0].body, { ttl: '900s' });
});

test('Gemini 3 image plugins still do not cache', async t => {
    const imageModel = { name: 'gemini-flash-31-image', ...models['gemini-flash-31-image'] };
    t.is(imageModel.type, 'GEMINI-3-IMAGE');
    t.false(createPlugin(Gemini3ImagePlugin, imageModel).supportsExplicitContextCache());
    t.false(createPlugin(Gemini25ImagePlugin, imageModel).supportsExplicitContextCache());
    t.true(createPlugin().supportsExplicitContextCache());

    const { cache, posts } = createCache({ now: 1_000_000 });
    const plugin = createPlugin(Gemini3ImagePlugin, imageModel);
    plugin.geminiContextCache = cache;
    const calls = [];
    plugin.executeRequest = async (request) => {
        calls.push(JSON.parse(JSON.stringify(request.data)));
        return plugin.parseResponse(okResponse());
    };
    const request = new CortexRequest({
        pathwayResolver: { pathway: { name: 'image' } },
        selectedEndpoint: imageModel.endpoints[0],
        url: imageModel.endpoints[0].url,
    });
    await plugin.execute('', { stream: false, contextCache: true }, { prompt: '' }, request);
    await cache.waitForPendingCreations();
    t.is(posts.length, 0);
    t.false('cachedContent' in calls[0]);
    t.truthy(calls[0].systemInstruction);
});
