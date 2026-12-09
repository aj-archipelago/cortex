import test from 'ava';
import management from '../../../pathways/system/entity/tools/sys_tool_colleague_management.js';
import { COLLEAGUE_AGENT_TOOL_NAMES } from '../../../lib/colleagueAgentTools.js';
import { buildLocalToolCatalog, getAlwaysVisibleLocalToolDefinitions } from '../../../pathways/system/entity/tools/shared/sys_entity_tools.js';

test('colleague management tools are first-class without browser callbacks', (t) => {
    const tools = Object.fromEntries(
        management.toolDefinition.map((definition) => [
            definition.function.name.toLowerCase(),
            { definition, pathwayName: 'sys_tool_colleague_management' },
        ]),
    );
    t.deepEqual(getAlwaysVisibleLocalToolDefinitions(tools).map(tool => tool.function.name).sort(),
        ['ListAssistants', 'LoadSkill', 'ReadAssistantTasks', 'ReviewFiles']);
    t.deepEqual(Object.keys(buildLocalToolCatalog(tools)).sort(), [...COLLEAGUE_AGENT_TOOL_NAMES].sort());
    t.true(COLLEAGUE_AGENT_TOOL_NAMES.has('createautomation'));
});
test.serial(
    'management sends only explicit tool parameters and a bound identity to the configured endpoint',
    async (t) => {
        const oldFetch = globalThis.fetch,
            oldEndpoint = process.env.CONCIERGE_AGENT_TOOLS_URL;
        process.env.CONCIERGE_AGENT_TOOLS_URL =
            'http://localhost:3002/api/agent-tools';
        let seen;
        globalThis.fetch = async (url, options) => {
            seen = { url, ...options, body: JSON.parse(options.body) };
            return { ok: true, json: async () => ({ name: 'New name' }) };
        };
        try {
            await management.executePathway({
                args: {
                    toolFunction: 'updatecolleaguesettings',
                    entityId: 'rowan',
                    contextId: 'run-context',
                    fileAccessPlan: [{ userContextId: 'owner' }],
                    agentToolsToken: 'bound-token',
                    model: 'inherited-model',
                    reasoningEffort: 'high',
                    _toolRequestId: 'request',
                    _parentToolCallId: 'call',
                    _colleagueToolParameters: {
                        name: 'New name',
                        entityId: 'other',
                        endpoint: 'http://evil.test',
                    },
                },
            });
            t.is(seen.url, process.env.CONCIERGE_AGENT_TOOLS_URL);
            t.deepEqual(seen.body.args, { name: 'New name' });
            t.is(seen.body.entityId, 'rowan');
            t.is(seen.body.contextId, 'owner');
            t.is(seen.headers.Authorization, 'Bearer bound-token');
            t.is(seen.redirect, 'error');
            await management.executePathway({
                args: {
                    toolFunction: 'answertaskquestion',
                    entityId: 'rowan',
                    contextId: 'owner',
                    agentToolsToken: 'bound-token',
                    _colleagueToolParameters: {
                        questionId: 'pending-question',
                        answer: 'Show the reviewed result; do not rebuild it.',
                        chatId: 'unrelated-chat',
                    },
                },
            });
            t.deepEqual(seen.body.args, {
                questionId: 'pending-question',
                answer: 'Show the reviewed result; do not rebuild it.',
            });
            await management.executePathway({ args: {
                toolFunction: 'updateassistantteam', entityId: 'rowan', contextId: 'owner', agentToolsToken: 'bound-token',
                _colleagueToolParameters: { teamId: 'paused-team', revision: 3, currentStep: 'Reviewing the final draft', owner: 'someone-else' },
            } });
            t.deepEqual(seen.body.args, { teamId: 'paused-team', revision: 3, currentStep: 'Reviewing the final draft' });
            const creation = {
                name: 'Source verifier', roleQuery: 'verification', broaderQuery: 'research',
                reviewedAssistantIds: [], creationBasis: 'current_assignment',
            };
            globalThis.fetch = async (_url, options) => {
                seen = { body: JSON.parse(options.body) };
                return { ok: true, json: async () => ({ assistants: [{ id: 'verifier' }] }) };
            };
            for (const creationBasis of ['current_assignment', undefined]) {
                const result = await management.executePathway({ args: {
                    toolFunction: 'createassistant', entityId: 'rowan', contextId: 'owner', agentToolsToken: 'bound-token',
                    _colleagueToolParameters: { ...creation, creationBasis },
                } });
                t.is(seen.body.tool, 'listassistants');
                t.deepEqual(seen.body.args, { query: 'verification', broaderQuery: 'research' });
                t.true(JSON.parse(result).needsRecruitment);
                t.deepEqual(JSON.parse(result).assistants, [{ id: 'verifier' }]);
            }
            for (const creationBasis of ['owner_request', 'recurring_gap']) {
                await management.executePathway({ args: {
                    toolFunction: 'createassistant', entityId: 'rowan', contextId: 'owner', agentToolsToken: 'bound-token',
                    _colleagueToolParameters: { ...creation, creationBasis, owner: 'someone-else' },
                } });
                t.is(seen.body.tool, 'createassistant');
                t.deepEqual(seen.body.args, { ...creation, creationBasis });
            }
            const finish = {
                teamId: 'paused-team', summary: 'Delivered here', artifacts: [], evidence: ['Observed delivery'], reviewTaskIds: ['review'],
                questionAnswers: [{ questionId: 'question', answer: 'Opened the reviewed result here' }],
            };
            await management.executePathway({ args: {
                toolFunction: 'finishassistantteam', entityId: 'rowan', contextId: 'owner', agentToolsToken: 'bound-token',
                _colleagueToolParameters: { ...finish, chatId: 'unrelated-chat', owner: 'someone-else' },
            } });
            t.deepEqual(seen.body.args, finish);
        } finally {
            globalThis.fetch = oldFetch;
            if (oldEndpoint === undefined)
                delete process.env.CONCIERGE_AGENT_TOOLS_URL;
            else process.env.CONCIERGE_AGENT_TOOLS_URL = oldEndpoint;
        }
    },
);

test('assistant settings tool accepts configured effort names without a fixed enum', t => {
    const setting = management.toolDefinition.find(d => d.function.name === 'UpdateColleagueSettings').function.parameters.properties.reasoningEffort;
    t.is(setting.type, 'string');
    t.is(setting.enum, undefined);
    t.regex(setting.description, /supportedReasoningEfforts/);
});

test('specialist authoring and skills use server tools in every execution context', t => {
    for (const name of ['CreateAssistant', 'ManageAssistantMaterials', 'LoadSkill', 'CreateSkill', 'EditSkill']) {
        const tool = management.toolDefinition.find(d => d.function.name === name);
        t.truthy(tool);
        t.true(COLLEAGUE_AGENT_TOOL_NAMES.has(name.toLowerCase()));
    }
    const materials = management.toolDefinition.find(d => d.function.name === 'ManageAssistantMaterials');
    t.deepEqual(materials.function.parameters.properties.action.enum, ['list', 'read', 'write', 'import', 'delete', 'history']);
    t.regex(materials.function.description, /Viewers cannot change shared expertise/);
});

test('paused-team follow-up tools accept an explicit optional team identifier', t => {
    for (const name of ['RecruitAssistant', 'MessageAssistants']) {
        const {parameters} = management.toolDefinition.find(tool => tool.function.name === name).function;
        t.is(parameters.properties.teamId.type, 'string');
        t.false(parameters.required.includes('teamId'));
    }
});

test('starting an independent team accepts the existing project ID without requiring it for the first team', t => {
    const { parameters } = management.toolDefinition.find(d => d.function.name === 'StartAssistantTeam').function;
    t.is(parameters.properties.independentOfTeamId.type, 'string');
    t.false(parameters.required.includes('independentOfTeamId'));
});
