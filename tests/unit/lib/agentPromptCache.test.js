import test from 'ava';
import OpenAIResponsesPlugin from '../../../server/plugins/openAiResponsesPlugin.js';
import { AgentMemorySnapshot, cacheClaudeAgentPrompt, buildAgentPromptMessages } from '../../../lib/agentPromptCache.js';
import HandleBars from '../../../lib/handleBars.js';
import { GeminiContextCache, splitCacheablePrefix, buildCachedGenerateBody, parseVertexModelEndpoint } from '../../../lib/geminiContextCache.js';
import Claude4VertexPlugin from '../../../server/plugins/claude4VertexPlugin.js';
import { Prompt } from '../../../server/prompt.js';
import { mockPathwayResolverMessages } from '../../helpers/mocks.js';

const source = [{ role: 'system', content: 'Stable instructions' }, { role: 'system', content: 'Runtime memory' }, { role: 'user', content: 'Hello' }];

test('Responses tool continuations preserve stable memory and the existing input prefix', async t => {
    const plugin = new OpenAIResponsesPlugin({ name: 'sys_entity_agent' }, {
        name: 'test-responses', type: 'OPENAI-RESPONSES', url: 'https://api.openai.com/v1/responses',
    });
    const prompt = new Prompt({ messages: buildAgentPromptMessages('Stable instructions\n', 'Stable memory') });
    const history = [{ role: 'user', content: 'Read the page' }];
    const params = { chatHistory: history, _promptNow: '2026-10-27T00:00:00Z' };
    const first = await plugin.getRequestParameters('', params, prompt);
    const next = await plugin.getRequestParameters('', { ...params, chatHistory: [...history,
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'FetchWebPageContent', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'Page content' },
    ] }, prompt);
    const firstInput = plugin.normalizeResponsesApiInput(first.messages);
    const nextInput = plugin.normalizeResponsesApiInput(next.messages);
    t.deepEqual(nextInput.slice(0, firstInput.length - 1), firstInput.slice(0, -1));
    t.true(JSON.stringify(firstInput[1]).includes('Stable memory'));
    t.is(nextInput.at(-2).type, 'function_call_output');
});
test('Claude breakpoints preserve system authority, tool results, and caller history', t => {
    const body = { system: 'Stable instructions\nRuntime memory', messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: '1', content: 'result' }] }] };
    const copy = structuredClone(body);
    const result = cacheClaudeAgentPrompt(body, source);
    t.deepEqual(body, copy);
    t.deepEqual(result.system.map(part => part.text), source.slice(0, 2).map(m => m.content));
    t.deepEqual(result.system[0].cache_control, { type: 'ephemeral' });
    t.like(result.messages[0].content[0], { type: 'tool_result', tool_use_id: '1', content: 'result', cache_control: { type: 'ephemeral' } });
});

test('agent Claude adapter enables caching after converting tool history', async t => {
    const { pathway, model } = mockPathwayResolverMessages;
    const plugin = new Claude4VertexPlugin({ ...pathway, name: 'sys_entity_agent' }, model);
    const result = await plugin.getRequestParameters('', { reasoningEffort: 'low' }, new Prompt({ messages: source }));
    t.is(result.system[0].text, 'Stable instructions');
    t.truthy(result.system[0].cache_control);
    t.truthy(result.messages.at(-1).content.at(-1).cache_control);
    t.is(result.output_config.effort, 'low');
});

test('snapshot deduplicates concurrent loads, isolates identity/key/mode and refreshes after writes', async t => {
    let calls = 0;
    const read = async () => ({ version: ++calls });
    const scope = new AgentMemorySnapshot();
    const identity = ['entity-a', 'key-a', true];
    const values = await Promise.all([scope.get(identity, read), scope.get(identity, read)]);
    t.is(calls, 1); t.is(values[0], values[1]);
    scope.invalidate(); t.is((await scope.get(identity, read)).version, 2);
    for (const next of [['entity-b','key-a',true], ['entity-b','key-b',true], ['entity-b','key-b',false]]) await scope.get(next, read);
    t.is(calls, 5);
    await new AgentMemorySnapshot().get(identity, read); t.is(calls, 6);
});

test('failed snapshot loads retry and run time remains fixed through nested templates', async t => {
    const scope = new AgentMemorySnapshot();
    await t.throwsAsync(scope.get(['a'], () => { throw new Error('read failed'); }));
    t.is(await scope.get(['a'], () => 'recovered'), 'recovered');
    const render = HandleBars.compile('{{renderTemplate context}}');
    t.is(render({ context: '{{now}}', _promptNow: '2026-10-26T00:00:00.000Z' }), '2026-10-26T00:00:00.000Z');
});

const target = parseVertexModelEndpoint('https://aiplatform.googleapis.com/v1/projects/test/locations/global/publishers/google/models/gemini-test');
const systemInstruction = { parts: [{ text: 'Stable system' }] };
const tools = [{ functionDeclarations: [{ name: 'SearchInternet', parameters: { type: 'OBJECT' } }] }];
const toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
const log = { info() {}, warn() {} };
test('Gemini agent cache includes tools and config, never waits, and invalidates on contract changes', async t => {
    let calls = 0; let sent;
    const cache = new GeminiContextCache({ log, post: async (url, body) => {
        sent = body; calls++; return { data: { name: 'projects/test/locations/global/cachedContents/test' } };
    } });
    const body = { systemInstruction, tools, toolConfig, contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
    const split = splitCacheablePrefix(body, { agent: true });
    t.deepEqual(split, { prefix: [], rest: body.contents });
    const args = { target, systemInstruction, tools, toolConfig, prefix: [], authToken: 'test' };
    t.is(cache.acquire(args), null);
    t.is(cache.acquire(args), null);
    await cache.waitForPendingCreations();
    t.is(calls, 1); t.deepEqual(sent.tools, tools); t.deepEqual(sent.toolConfig, toolConfig);
    const hit = cache.acquire(args); t.truthy(hit);
    const request = buildCachedGenerateBody(body, split.rest, hit.name);
    t.falsy(request.tools); t.falsy(request.toolConfig); t.falsy(request.systemInstruction);
    t.deepEqual(request.contents, body.contents);
    t.is(cache.acquire({ ...args, toolConfig: { functionCallingConfig: { mode: 'NONE' } } }), null);
    t.is(cache.acquire({ ...args, tools: [] }), null);
    await cache.waitForPendingCreations(); t.is(calls, 3);
    t.is(splitCacheablePrefix(body), null, 'file caching retains its original opt-in contract');
});

test('Gemini cache creation failure stays off the request path and is negatively cached', async t => {
    let calls = 0;
    const cache = new GeminiContextCache({ log, post: async () => { calls++; throw new Error('unsupported'); } });
    const args = { target, systemInstruction, prefix: [], tools };
    t.is(cache.acquire(args), null); await cache.waitForPendingCreations();
    t.is(cache.acquire(args), null); t.is(calls, 1);
});

 test('chat endpoint affinity is stable across order changes and excludes unhealthy endpoints', async t => {
    const { selectEndpoint } = await import('../../../lib/requestExecutor.js');
    const endpoint = name => ({ name, url: `https://${name}.test`, monitor: { healthy: true } });
    const model = { name: 'test', endpoints: [endpoint('a'), endpoint('b')] };
    const options = { affinityKey: 'chat-1' };
    const first = selectEndpoint(model, options);
    t.is(selectEndpoint({ ...model, endpoints: [...model.endpoints].reverse() }, options), first);
    first.monitor.healthy = false;
    t.not(selectEndpoint(model, options), first);
 });

test('Gemini cached request rejection retries once with the full uncached tool contract', async t => {
    const { default: Gemini15ChatPlugin } = await import('../../../server/plugins/gemini15ChatPlugin.js');
    const { pathway, model } = mockPathwayResolverMessages;
    const plugin = new Gemini15ChatPlugin({ ...pathway, name: 'sys_entity_agent' }, model);
    let dropped = false;
    plugin.geminiContextCache = {
        acquire: () => ({ key: 'test', name: 'cachedContents/test' }),
        drop: () => { dropped = true; },
    };
    const original = { systemInstruction, tools, toolConfig, contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
    const request = { data: original, selectedEndpoint: { url: 'https://aiplatform.googleapis.com/v1/projects/test/locations/global/publishers/google/models/gemini-test' } };
    const requests = [];
    plugin.executeRequest = async req => {
        requests.push(structuredClone(req.data));
        if (requests.length === 1) throw Object.assign(new Error('cached content not found'), { status: 404 });
        return 'answer';
    };
    t.is(await plugin.executeWithContextCache(request, 'test'), 'answer');
    t.true(dropped); t.is(requests.length, 2);
    t.is(requests[0].cachedContent, 'cachedContents/test');
    t.deepEqual(requests[1], original);
});

test('clock updates preserve the Claude system and cache boundary before runtime metadata', async t => {
    const { buildAgentPromptMessages, RUNTIME_METADATA_PREFIX } = await import('../../../lib/agentPromptCache.js');
    const { pathway, model } = mockPathwayResolverMessages;
    const plugin = new Claude4VertexPlugin({ ...pathway, name: 'sys_entity_agent' }, model);
    const prompt = new Prompt({ messages: buildAgentPromptMessages('Stable instructions\n', '{{memorySelf}}') });
    const args = { memorySelf: 'Remember the requirements', chatHistory: [{ role: 'user', content: 'Say READY' }] };
    const first = await plugin.getRequestParameters('', { ...args, _promptNow: '2026-10-26T00:00:00Z' }, prompt);
    const next = await plugin.getRequestParameters('', { ...args, _promptNow: '2026-10-26T00:01:00Z' }, prompt);
    t.deepEqual(first.system, next.system);
    t.false(JSON.stringify(first.system).includes('2026-10-26'));
    const content = next.messages.at(-1).content;
    t.true(content.at(-1).text.startsWith(RUNTIME_METADATA_PREFIX));
    t.falsy(content.at(-1).cache_control);
    t.truthy(content.find(part => part.text?.trim() === 'Say READY').cache_control);
});

test('runtime metadata gives empty agent histories valid Gemini contents and preserves tool continuation turns', async t => {
    const { buildAgentPromptMessages } = await import('../../../lib/agentPromptCache.js');
    const { default: Gemini3ReasoningVisionPlugin } = await import('../../../server/plugins/gemini3ReasoningVisionPlugin.js');
    const { pathway, model } = mockPathwayResolverMessages;
    const plugin = new Gemini3ReasoningVisionPlugin({ ...pathway, name: 'sys_entity_agent' }, model);
    const prompt = new Prompt({ messages: buildAgentPromptMessages('Instructions\n') });
    const request = { pathway: {} };
    const empty = plugin.getRequestParameters('', { chatHistory: [], _promptNow: '2026-10-26T00:00:00Z' }, prompt, request);
    t.is(empty.contents.length, 1);
    const history = [{ role: 'user', content: 'Inspect a schema' }, { role: 'assistant', content: '', tool_calls: [{ id: 'SearchAvailableTools_1', function: { name: 'SearchAvailableTools', arguments: '{"query":"CreateAssistant"}' } }] }, { role: 'tool', tool_call_id: 'SearchAvailableTools_1', content: '{"schema":"test"}' }];
    const continuation = plugin.getRequestParameters('', { chatHistory: history }, prompt, request);
    t.true(continuation.contents.some(message => message.parts.some(part => part.text === 'Inspect a schema')));
    t.true(continuation.contents.some(message => message.parts.some(part => part.functionResponse?.name === 'SearchAvailableTools')));
});

test('a Gemini resource-location policy refusal suppresses creation across different prompts', async t => {
    let calls = 0;
    const cache = new GeminiContextCache({ log, post: async () => { calls++; throw new Error('constraints/gcp.resourceLocations'); } });
    cache.acquire({ target, systemInstruction, prefix: [] });
    await cache.waitForPendingCreations();
    t.is(cache.acquire({ target, systemInstruction: { parts: [{ text: 'Another user prompt' }] }, prefix: [] }), null);
    await cache.waitForPendingCreations(); t.is(calls, 1);
});

test('context pressure includes cached input without double-counting Gemini usage', async t => {
    const { promptOccupancyTokens } = await import('../../../lib/agentPromptCache.js');
    t.is(promptOccupancyTokens({ input_tokens: 0, cache_read_input_tokens: 5000, cache_creation_input_tokens: 300 }, 'CLAUDE-4-VERTEX'), 5300);
    t.is(promptOccupancyTokens({ input_tokens: 300, cache_read_input_tokens: 5000 }, 'OPENAI-RESPONSES'), 5300);
    t.is(promptOccupancyTokens({ input_tokens: 300, cache_read_input_tokens: 5000 }, 'GEMINI-3-REASONING-VISION'), 5300);
    t.is(promptOccupancyTokens(undefined, 'GEMINI'), null);
});

test('single-system chat templates see memory instructions and notes in the first message', t => {
    const messages = buildAgentPromptMessages('Instructions', 'Private standing preference', 'OPENAI-VISION');
    t.true(messages[0].content.includes('Private standing preference'));
    t.is(messages.filter(m => m.role === 'system').length, 1);
    t.is(buildAgentPromptMessages('Instructions', 'Private standing preference', 'CLAUDE-4-VERTEX')[1].content, 'Private standing preference');
});
