import test from 'ava';
import { isAgentToolAvailable, CONCIERGE_AGENT_TOOL_NAMES } from '../../../lib/mediaAgentTools.js';
import {
    getAlwaysVisibleLocalToolDefinitions,
    getToolsForEntity,
} from '../../../pathways/system/entity/tools/shared/sys_entity_tools.js';

const toolEntry = (name) => ({
    definition: {
        type: 'function',
        function: {
            name,
            description: `${name} description`,
            parameters: { type: 'object', properties: {} },
        },
    },
});

test('lazy local tool search keeps WorkspaceSSH always visible', (t) => {
    const tools = {
        workspacessh: toolEntry('WorkspaceSSH'),
        searchinternet: toolEntry('SearchInternet'),
    };

    const visible = getAlwaysVisibleLocalToolDefinitions(tools);

    t.deepEqual(visible.map(tool => tool.function.name), ['WorkspaceSSH', 'SearchInternet']);
});

test('default entity does not expose WorkspaceSSH even with wildcard tools', (t) => {
    const entityConfig = {
        isDefault: true,
        tools: ['*'],
        customTools: {
            workspacessh: toolEntry('WorkspaceSSH'),
            searchinternet: toolEntry('SearchInternet'),
        },
    };

    const { entityTools, entityToolsOpenAiFormat } = getToolsForEntity(entityConfig);
    const toolNames = entityToolsOpenAiFormat.map(tool => tool.function.name);

    t.false('workspacessh' in entityTools);
    t.true(toolNames.includes('SearchInternet'));
    t.false(toolNames.includes('WorkspaceSSH'));
    t.deepEqual(getAlwaysVisibleLocalToolDefinitions(entityTools).map(tool => tool.function.name), ['SearchInternet']);
});

test('personal entity keeps WorkspaceSSH when explicitly available', (t) => {
    const entityConfig = {
        isDefault: false,
        tools: ['*'],
        customTools: {
            workspacessh: toolEntry('WorkspaceSSH'),
        },
    };

    const { entityTools, entityToolsOpenAiFormat } = getToolsForEntity(entityConfig);
    const toolNames = entityToolsOpenAiFormat.map(tool => tool.function.name);

    t.truthy(entityTools.workspacessh);
    t.true(toolNames.includes('WorkspaceSSH'));
});

for (const entity of [
    { id: 'personal', personalOwnerId: 'user' },
    { id: 'created', kind: 'colleague' },
    { id: 'shared', assocUserIds: ['user', 'another-user'] },
    { id: 'default', isDefault: true },
]) {
    test(`${entity.id} has an always-visible inbox tool even with a legacy allowlist`, (t) => {
        const { entityTools, entityToolsOpenAiFormat } = getToolsForEntity({
            ...entity,
            tools: ['SearchInternet'],
            customTools: { notifyuser: toolEntry('NotifyUser') },
        });
        t.truthy(entityTools.notifyuser);
        t.true(entityToolsOpenAiFormat.some(tool => tool.function.name === 'NotifyUser'));
        t.true(getAlwaysVisibleLocalToolDefinitions(entityTools).some(tool => tool.function.name === 'NotifyUser'));
    });
}

test('internal system entities do not get an inbox tool', (t) => {
    const { entityTools } = getToolsForEntity({
        isSystem: true,
        tools: ['*'],
        customTools: { notifyuser: toolEntry('NotifyUser') },
    });
    t.falsy(entityTools.notifyuser);
});

 test('specialist administration remains discoverable without an unconditional schema', t => {
    const tools = { createassistant: toolEntry('CreateAssistant'), startassistantteam: toolEntry('StartAssistantTeam'), readassistanttasks: toolEntry('ReadAssistantTasks'), loadskill: toolEntry('LoadSkill') };
    t.deepEqual(getAlwaysVisibleLocalToolDefinitions(tools).map(tool => tool.function.name), ['ReadAssistantTasks', 'LoadSkill']);
    t.truthy(tools.createassistant); t.truthy(tools.startassistantteam);
});

test('applets can discover LoadSkill without gaining other personal gateway tools', t => {
    const {entityTools} = getToolsForEntity({tools: ['*'], customTools: { loadskill: toolEntry('LoadSkill'), editskill: toolEntry('EditSkill'), media: toolEntry('Media') }});
    const available = Object.keys(entityTools).filter(name => isAgentToolAvailable(name, {hasAgentGateway: true, skillsOnly: true}));
    t.deepEqual(available.filter(name => CONCIERGE_AGENT_TOOL_NAMES.has(name)), ['loadskill']);
    t.true(getAlwaysVisibleLocalToolDefinitions(entityTools).some(tool => tool.function.name === 'LoadSkill'));
});
