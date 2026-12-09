import test from 'ava';
import { getAssistantYield, shouldCheckpointReplies } from '../../../lib/assistantHandoffs.js';

const tools = { askuser: { pathwayName: 'sys_tool_colleague_management' } };
const result = { success: true, toolFunction: 'askuser', result: { result: JSON.stringify({ success: true, assistantYield: true, message: 'Waiting for an answer.' }) } };
test('only the native gateway can yield and release the agent turn', t => {
    t.is(getAssistantYield([result], tools), 'Waiting for an answer.');
    t.is(getAssistantYield([{ ...result, success: false }], tools), null);
    t.is(getAssistantYield([{ ...result, toolFunction: 'filecollection' }], tools), null);
    t.is(getAssistantYield([result], { askuser: { pathwayName: 'client_side_execution' } }), null);
    t.is(getAssistantYield([{ ...result, result: 'not json' }], tools), null);
    t.is(getAssistantYield([{ ...result, result: JSON.stringify({ success: true }) }], tools), null);
});


test('team handback and checkpoint tools end a turn only after a successful native receipt', t => {
    for (const name of ['completeassistanttask', 'finishassistantteam', 'continueassistanttask']) {
        t.is(getAssistantYield([{ ...result, toolFunction: name }], { [name]: tools.askuser }), 'Waiting for an answer.');
        t.is(getAssistantYield([{ ...result, toolFunction: name, result: JSON.stringify({ success: false, assistantYield: true }) }], { [name]: tools.askuser }), null);
    }
});

test.serial('independent work checkpoints once the bound turn has all its replies', async t => {
    const previousEndpoint = process.env.CONCIERGE_AGENT_TOOLS_URL;
    const oldFetch = globalThis.fetch;
    const tracked = { ...result, result: JSON.stringify({ success: true, checkAssistantReplies: true }) };
    const resolver = {};
    const args = { agentToolsToken: 'test-token', entityId: 'editor', contextId: 'owner' };
    let ready = false;
    let calls = 0;
    process.env.CONCIERGE_AGENT_TOOLS_URL = 'https://test.invalid/tools';
    globalThis.fetch = async (url, init) => {
        t.is(url, 'https://test.invalid/tools');
        t.deepEqual(JSON.parse(init.body), { tool: 'assistantreplystatus', entityId: 'editor', contextId: 'owner' });
        t.is(init.redirect, 'error');
        calls++;
        return { ok: true, json: async () => ({ ready }) };
    };
    t.teardown(() => {
        globalThis.fetch = oldFetch;
        if (previousEndpoint === undefined) delete process.env.CONCIERGE_AGENT_TOOLS_URL;
        else process.env.CONCIERGE_AGENT_TOOLS_URL = previousEndpoint;
    });
    t.false(await shouldCheckpointReplies({}, [tracked], {}, args, false));
    t.is(calls, 0);
    t.false(await shouldCheckpointReplies(resolver, [tracked], tools, args, false));
    ready = true;
    t.false(await shouldCheckpointReplies(resolver, [], tools, args, false));
    t.is(calls, 1);
    resolver.nextReplyCheck = 0;
    t.true(await shouldCheckpointReplies(resolver, [], tools, args, false));
    t.true(await shouldCheckpointReplies(resolver, [], tools, args, true));
    t.is(calls, 2);
});
