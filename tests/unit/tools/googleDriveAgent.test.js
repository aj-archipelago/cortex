import test from 'ava';
import googleDrive from '../../../pathways/system/entity/tools/sys_tool_google_drive.js';
import { CONCIERGE_AGENT_TOOL_NAMES } from '../../../lib/mediaAgentTools.js';
import { classifyToolPermission } from '../../../lib/toolPermissionReview.js';
import { buildLocalToolCatalog, getAlwaysVisibleLocalToolDefinitions } from '../../../pathways/system/entity/tools/shared/sys_entity_tools.js';

test('Google Drive is discoverable, with safe reads and reviewed writes', (t) => {
    const tools = { googledrive: { definition: googleDrive.toolDefinition, pathwayName: 'sys_tool_google_drive' } };
    t.true(CONCIERGE_AGENT_TOOL_NAMES.has('googledrive'));
    t.deepEqual(getAlwaysVisibleLocalToolDefinitions(tools), []);
    t.true(buildLocalToolCatalog(tools).googledrive.description.includes('Google Docs'));
    for (const operation of ['status', 'search', 'read', 'comments', 'permissions', 'activity'])
        t.is(classifyToolPermission('googledrive', tools.googledrive, { operation }).classification, 'safe');
    for (const operation of ['upload_file', 'create_document', 'edit_document', 'share', 'comment'])
        t.is(classifyToolPermission('googledrive', tools.googledrive, { operation }).classification, 'questionable');
    t.is(classifyToolPermission('googledrive', { ...tools.googledrive, mcpServer: 'external' }, { operation: 'read' }).classification, 'questionable');
});

test.serial('Google tool forwards only explicit arguments through the bound gateway', async (t) => {
    const original = globalThis.fetch;
    const old = process.env.CONCIERGE_AGENT_TOOLS_URL;
    process.env.CONCIERGE_AGENT_TOOLS_URL = 'https://concierge.example/api/agent-tools';
    const calls = [];
    globalThis.fetch = async (url, options) => { calls.push({ url, ...options, body: JSON.parse(options.body) }); return { ok: true, json: async () => ({ files: [] }) }; };
    try {
        await googleDrive.executePathway({ args: { toolFunction: 'googledrive', agentToolsToken: 'scoped-token', entityId: 'assistant', contextId: 'bound-context', _toolRequestId: 'turn', _parentToolCallId: 'call', _agentToolParameters: { operation: 'search', query: 'research', userId: 'other-user', endpoint: 'https://attacker.example' } } });
        t.deepEqual(calls[0].body.args, { operation: 'search', query: 'research' });
        t.is(calls[0].body.entityId, 'assistant');
        t.is(calls[0].body.contextId, 'bound-context');
        t.is(calls[0].url, process.env.CONCIERGE_AGENT_TOOLS_URL);
        t.is(calls[0].redirect, 'error');
        const result = await googleDrive.executePathway({ args: { toolFunction: 'googledrive' } });
        t.truthy(JSON.parse(result).error);
        t.is(calls.length, 1);
    } finally { globalThis.fetch = original; if (old === undefined) delete process.env.CONCIERGE_AGENT_TOOLS_URL; else process.env.CONCIERGE_AGENT_TOOLS_URL = old; }
});
