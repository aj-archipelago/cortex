import test from 'ava';
import { conversationToolKey, readConversationTools, rememberConversationTools, sortToolDefinitions } from '../../../lib/agentToolCache.js';
import { getAlwaysVisibleLocalToolDefinitions } from '../../../pathways/system/entity/tools/shared/sys_entity_tools.js';

const scope = { contextId: 'user', contextKey: 'private-key', entityId: 'assistant', chatId: 'chat' };
test('conversation tool hints isolate users, credentials, assistants and chats', t => {
    const key = conversationToolKey(scope);
    t.false(key.includes('private-key'));
    for (const field of Object.keys(scope)) t.not(conversationToolKey({ ...scope, [field]: 'other' }), key);
    t.is(conversationToolKey({ ...scope, chatId: null }), null);
});

test('remembered schemas use the current allowed catalog and stable order', async t => {
    const names = await readConversationTools(scope, { status: 'ready', zrevrange: async () => ['OldTool', 'ChangedTool', '<invalid>'] });
    const current = { changedtool: { definition: { type: 'function', function: { name: 'ChangedTool', description: 'Current schema' } } },
        fetchwebpagecontent: { definition: { type: 'function', function: { name: 'FetchWebPageContent' } } } };
    const tools = sortToolDefinitions(getAlwaysVisibleLocalToolDefinitions(current, names));
    t.deepEqual(tools.map(tool => tool.function.name), ['ChangedTool', 'FetchWebPageContent']);
    t.is(tools[0].function.description, 'Current schema');
    t.deepEqual(await readConversationTools(scope, { status: 'reconnecting' }), []);
    t.deepEqual(await readConversationTools(scope, { status: 'ready', zrevrange: async () => { throw new Error('unavailable'); } }), []);
});

test('tool hints are bounded and expire without storing arguments or results', async t => {
    const calls = [];
    const transaction = Object.fromEntries(['zadd', 'zremrangebyrank', 'expire'].map(method => [method, (...args) => { calls.push([method, ...args]); return transaction; }]));
    transaction.exec = async () => [];
    await rememberConversationTools(scope, Array.from({ length: 50 }, (_, i) => `Tool${i}`), { status: 'ready', multi: () => transaction });
    t.is(calls[0].length, 66);
    t.deepEqual(calls[1].slice(2), [0, -33]);
    t.is(calls[2][2], 86400);
});
