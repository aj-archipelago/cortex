import test from 'ava';
import { callMcpTool } from '../../../lib/mcpClient.js';
import logger from '../../../lib/logger.js';

test.serial('MCP diagnostics retain status without private arguments, results or error payloads', async t => {
    const logs = [];
    const original = { info: logger.info, error: logger.error };
    logger.info = logger.error = value => logs.push(String(value));
    t.teardown(() => Object.assign(logger, original));
    let fail = false;
    const clients = new Map([['test', { client: { transport: {}, callTool: async ({ arguments: args }) => {
        t.is(args.query, 'PRIVATE_ARGUMENT');
        if (fail) throw new Error('PRIVATE_FAILURE');
        return { content: [{ type: 'text', text: 'PRIVATE_RESULT' }] };
    } }, connectTimestamp: Date.now() }]]);
    t.deepEqual(await callMcpTool(clients, 'test__search', { query: 'PRIVATE_ARGUMENT' }), { result: 'PRIVATE_RESULT' });
    fail = true;
    await t.throwsAsync(callMcpTool(clients, 'test__search', { query: 'PRIVATE_ARGUMENT' }), { message: 'PRIVATE_FAILURE' });
    t.true(logs.some(value => value.includes('calling tool search')));
    t.true(logs.some(value => value.includes('FAILED search')));
    t.false(logs.some(value => /PRIVATE_/.test(value)));
});
