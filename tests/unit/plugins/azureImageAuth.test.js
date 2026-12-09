import test from 'ava';
import axios from 'axios';
import OpenAIDallE3Plugin from '../../../server/plugins/openAiDallE3Plugin.js';
import OpenAIImagePlugin from '../../../server/plugins/openAiImagePlugin.js';

const url = 'https://images.example/openai/images/generations?api-version=2024-10-21';
const entra = { auth: { type: 'azure-entra', scope: 'image-scope' } };
function setup(Plugin, t) {
    const plugin = new Plugin({ name: 'images' }, { name: 'images', maxTokenLength: 4096 });
    plugin.config = { get: () => ({ getAccessToken: async scope => {
        t.is(scope, 'image-scope');
        return 'image-test-token';
    } }) };
    return plugin;
}

test.serial('multipart edits apply the selected endpoint auth without changing image boundaries or key auth', async t => {
    const plugin = setup(OpenAIDallE3Plugin, t);
    const calls = [];
    const post = axios.post;
    axios.post = async (url, body, { headers }) => {
        calls.push({ url, boundary: body.getBoundary(), headers });
        return { data: { ok: true } };
    };
    t.teardown(() => { axios.post = post; });
    for (const selectedEndpoint of [entra, {}]) {
        await plugin.execute('edit', { input_image: 'data:image/png;base64,AA==' }, null, {
            url, selectedEndpoint, headers: { 'api-key': 'test-key', 'Content-Type': 'application/json' },
        });
    }
    for (const call of calls) {
        t.is(call.url, 'https://images.example/openai/images/edits?api-version=2025-04-01-preview');
        t.is(call.headers['content-type'], 'multipart/form-data; boundary=' + call.boundary);
    }
    t.is(calls[0].headers.Authorization, 'Bearer image-test-token');
    t.false('api-key' in calls[0].headers);
    t.is(calls[1].headers['api-key'], 'test-key');
});

test.serial('legacy polling uses the submit endpoint, Azure operation ID and endpoint credentials', async t => {
    const plugin = setup(OpenAIImagePlugin, t);
    const get = axios.get;
    const polls = [];
    axios.get = async (path, {headers}) => {
        polls.push({ path, headers });
        return { data: { status: 'succeeded' } };
    };
    t.teardown(() => { axios.get = get; });
    plugin.executeRequest = async (request) => {
        t.false(request.executionPolicy.allowDuplicateRequests);
        return { id: 'provider-id' };
    };
    const result = await plugin.execute('generate', {}, null, {
        url: url.replace('generations?', 'generations:submit?'),
        selectedEndpoint: entra, headers: { 'api-key': 'stale' },
        requestId: 'local-id', pathwayResolver: {requestId: 'chat-id'},
    });
    t.is(JSON.parse(result).status, 'succeeded');
    t.deepEqual(polls, [{path: 'https://images.example/openai/operations/images/provider-id?api-version=2024-10-21', headers: { Authorization: 'Bearer image-test-token' }}]);
});
