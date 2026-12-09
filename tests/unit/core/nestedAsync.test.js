import test from 'ava';
import { Readable } from 'node:stream';
import { config } from '../../../config.js';
import { callPathway } from '../../../lib/pathwayTools.js';
import CortexResponse from '../../../lib/cortexResponse.js';
import { PathwayResolver } from '../../../server/pathwayResolver.js';
import { requestState } from '../../../server/requestState.js';
import { cancelLocalRequest } from '../../../server/requestCancellation.js';
import pubsub from '../../../server/pubsub.js';
import entityAgent from '../../../pathways/system/entity/sys_entity_agent.js';
import { mockConfig, mockModelEndpoints, mockPathwayString } from '../../helpers/mocks.js';

async function setup(t) {
    const events = [];
    const children = [];
    const pathways = {};
    const originalGet = config.get.bind(config);
    config.get = key => key.startsWith('pathways.fixture_')
        ? pathways[key.slice('pathways.'.length)] : originalGet(key);
    const subscription = await pubsub.subscribe('REQUEST_PROGRESS', event => events.push(event.requestProgress));
    const create = (name, executePathway) => new PathwayResolver({
        config: mockConfig,
        endpoints: mockModelEndpoints,
        pathway: { ...mockPathwayString, name, executePathway },
        args: {},
    });
    const register = (name, executePathway) => {
        pathways[name] = {
            rootResolver: async (_parent, args, context) => {
                const child = create(name, executePathway);
                children.push(child);
                context.pathwayResolver = child;
                return { result: await child.resolve(args) };
            },
        };
    };
    let root;
    const run = async executePathway => {
        root = create('fixture_root', executePathway);
        const args = { async: true, stream: false };
        await root.resolve(args);
        await requestState[root.requestId].resolver(args);
        for (const resolver of [root, ...children]) {
            t.is(requestState[resolver.requestId], undefined, 'settled parent and child state retired');
        }
        return root;
    };
    t.teardown(() => {
        config.get = originalGet;
        pubsub.unsubscribe(subscription);
    });
    return { events, children, register, run };
}

test.serial('awaited nested async results survive multiple levels and only the root completes', async t => {
    const h = await setup(t);
    const leafData = JSON.stringify({ items: [{ title: 'search result' }] });
    h.register('fixture_leaf', async () => leafData);
    h.register('fixture_middle', async ({ args, resolver }) => {
        const result = await callPathway('fixture_leaf', args, resolver);
        t.is(result, leafData);
        resolver.pathwayResultData.artifacts = [{ uri: 'test://artifact', data: 'private-binary' }];
        return `Used ${result}`;
    });
    const root = await h.run(async ({ args, resolver }) => {
        const result = await callPathway('fixture_middle', args, resolver);
        t.is(result, `Used ${leafData}`);
        t.is(h.events.filter(event => event.progress === 1).length, 0);
        return 'Completed digest';
    });
    const terminal = h.events.filter(event => event.progress === 1);
    t.is(terminal.length, 1);
    t.is(terminal[0].requestId, root.requestId);
    t.is(JSON.parse(terminal[0].data), 'Completed digest');
    t.deepEqual(JSON.parse(terminal[0].info).artifacts, [{ uri: 'test://artifact' }]);
    t.true(h.children.every(child => child.rootRequestId === root.requestId));
});

for (const kind of ['empty', 'error']) {
    test.serial(`${kind} child permits parent recovery without publishing premature completion`, async t => {
        const h = await setup(t);
        h.register('fixture_failure', async () => {
            if (kind === 'error') throw new Error('Invalid index: wire');
            return null;
        });
        await h.run(async ({ args, resolver }) => {
            t.is(await callPathway('fixture_failure', args, resolver), null);
            t.is(h.events.filter(event => event.progress === 1).length, 0);
            if (kind === 'error') t.deepEqual(resolver.errors, ['Invalid index: wire']);
            // The agent consumes tool errors and clears them after recovery.
            resolver.errors = [];
            return 'Recovered digest';
        });
        const terminal = h.events.filter(event => event.progress === 1);
        t.is(terminal.length, 1);
        t.is(terminal[0].error, '');
        t.is(JSON.parse(terminal[0].data), 'Recovered digest');
    });
}

test.serial('a child canceled before its caller resumes returns no result and never executes', async t => {
    const h = await setup(t);
    h.register('fixture_cancel_before_start', async () => t.fail('canceled child executed'));
    const originalGet = config.get;
    config.get = key => {
        const pathway = originalGet(key);
        if (key !== 'pathways.fixture_cancel_before_start') return pathway;
        return { ...pathway, rootResolver: async (...params) => {
            const result = await pathway.rootResolver(...params);
            cancelLocalRequest(result.result);
            return result;
        } };
    };
    await h.run(async ({ args, resolver }) => {
        t.is(await callPathway('fixture_cancel_before_start', args, resolver), null);
        return 'parent done';
    });
});

test.serial('root failures still publish one terminal error', async t => {
    const h = await setup(t);
    await h.run(async () => { throw new Error('Root failed'); });
    t.is(h.events.length, 1);
    t.is(h.events[0].progress, 1);
    t.is(h.events[0].error, 'Root failed');
});

test.serial('root cancellation remains visible to nested async work and terminates once', async t => {
    const h = await setup(t);
    let attempts = 0;
    h.register('fixture_cancel', async ({ resolver }) => {
        attempts++;
        t.false(resolver.isCanceled());
        requestState[resolver.rootRequestId].canceled = true;
        t.true(resolver.isCanceled());
        throw new Error('Request canceled');
    });
    await h.run(async ({ args, resolver }) => {
        await callPathway('fixture_cancel', args, resolver);
        t.true(resolver.isCanceled());
        t.is(h.events.filter(event => event.progress === 1).length, 0);
        // Match the parent's decision to stop when cancellation is observed.
        return null;
    });
    const terminal = h.events.filter(event => event.progress === 1);
    t.is(attempts, 1);
    t.is(terminal.length, 1);
    t.is(terminal[0].data, '');
    t.is(terminal[0].error, 'Request canceled');
});

test.serial('streaming children still deliver SSE progress and return no direct result', async t => {
    const h = await setup(t);
    h.register('fixture_stream', async ({ resolver }) => {
        resolver.model = { ...resolver.model, type: 'OPENAI-CHAT' };
        return Readable.from([
            'data: {"choices":[{"delta":{"content":"streamed text"}}]}\n\n',
            'data: [DONE]\n\n',
        ]);
    });
    await h.run(async ({ args, resolver }) => {
        t.is(await callPathway('fixture_stream', { ...args, stream: true }, resolver), null);
        t.true(h.events.some(event => event.data.includes('streamed text')));
        t.is(h.events.filter(event => event.progress === 1).length, 0);
        return 'Parent done';
    });
    t.is(h.events.filter(event => event.progress === 1).length, 1);
});

test.serial('synchronous child behavior and result merging are unchanged', async t => {
    const h = await setup(t);
    h.register('fixture_sync', async ({ resolver }) => {
        resolver.pathwayResultData.citations = [{ title: 'source' }];
        return 'Synchronous result';
    });
    await h.run(async ({ resolver }) => {
        t.is(await callPathway('fixture_sync', { async: false, stream: false }, resolver), 'Synchronous result');
        t.deepEqual(resolver.pathwayResultData.citations, [{ title: 'source' }]);
        t.is(h.events.length, 0);
        return 'Parent done';
    });
});

test.serial('async CortexResponse returns text and merges its artifacts exactly once', async t => {
    const h = await setup(t);
    h.register('fixture_response', async () => new CortexResponse({
        output_text: 'Tool output', artifacts: [{ uri: 'test://output' }],
    }));
    await h.run(async ({ args, resolver }) => {
        t.is(await callPathway('fixture_response', args, resolver), 'Tool output');
        t.deepEqual(resolver.pathwayResultData.artifacts, [{ uri: 'test://output' }]);
        return 'Parent done';
    });
    t.is(h.events.filter(event => event.progress === 1).length, 1);
});

for (const fails of [false, true]) {
    test.serial(`agent consumes an async tool ${fails ? 'failure and recovers' : 'result'} before root completion`, async t => {
        const h = await setup(t);
        h.register('fixture_agenttool', async () => {
            if (fails) throw new Error('Invalid index: wire');
            return 'Retrieved search content';
        });
        const tool = {
            pathwayName: 'fixture_agenttool',
            definition: { type: 'function', function: {
                name: 'FixtureTool', description: 'Fixture',
                parameters: { type: 'object', properties: {} },
            } },
        };
        await h.run(async ({ args, resolver }) => {
            resolver.promptAndParse = async nextArgs => {
                const result = nextArgs.chatHistory.find(message => message.role === 'tool');
                t.truthy(result);
                t.true(result.content.includes(fails ? 'returned null result' : 'Retrieved search content'));
                t.deepEqual(resolver.errors, []);
                t.is(h.events.filter(event => event.progress === 1).length, 0);
                return 'Agent final answer';
            };
            return entityAgent.toolCallback({
                ...args, chatHistory: [{ role: 'user', content: 'Use the tool' }],
                entityTools: { fixturetool: tool }, entityToolsOpenAiFormat: [tool.definition],
            }, { tool_calls: [{
                id: 'fixture-call', type: 'function',
                function: { name: 'FixtureTool', arguments: '{}' },
            }] }, resolver);
        });
        const terminal = h.events.filter(event => event.progress === 1);
        t.is(terminal.length, 1);
        t.is(terminal[0].error, '');
        t.is(JSON.parse(terminal[0].data), 'Agent final answer');
    });
}

test.serial('concurrent children keep results separate and never complete their shared parent', async t => {
    const h = await setup(t);
    h.register('fixture_parallel', async ({ args }) => args.text);
    await h.run(async ({ args, resolver }) => {
        const results = await Promise.all(['first', 'second', 'third'].map(text =>
            callPathway('fixture_parallel', { ...args, text }, resolver)));
        t.deepEqual(results, ['first', 'second', 'third']);
        t.is(h.events.filter(event => event.progress === 1).length, 0);
        return 'All done';
    });
    t.is(h.events.filter(event => event.progress === 1).length, 1);
});

test.serial('nested children retain their captured grant outside model arguments', async t => {
    const { withStorageGrant, getStorageGrant } = await import('../../../helper-apps/cortex-file-handler/src/security/storageGrant.js');
    const state = { token: 'test-only-grant', claims: { sub: 'alice' } };
    const h = await setup(t);
    h.register('fixture_granted_child', async ({ args }) => {
        t.is(getStorageGrant(), state);
        t.false(JSON.stringify(args).includes(state.token));
        return 'child';
    });
    await withStorageGrant(state, () => h.run(async ({ args, resolver }) => {
        t.is(getStorageGrant(), state);
        t.is(await callPathway('fixture_granted_child', args, resolver), 'child');
        t.false(Object.keys(resolver).includes('storageGrant'));
        return 'parent';
    }));
    t.is(getStorageGrant(), null);
    t.is(h.events.filter(event => event.progress === 1).length, 1);
});
