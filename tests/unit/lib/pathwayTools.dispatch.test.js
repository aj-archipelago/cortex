import test from 'ava';
import { config } from '../../../config.js';
import logger from '../../../lib/logger.js';
import { callPathway } from '../../../lib/pathwayTools.js';
import { requestState } from '../../../server/requestState.js';

function setup(t, rootResolver, defaultInputParameters = {}) {
    const previous = config.get('pathways');
    const info = logger.info;
    const logs = [];
    logger.info = message => logs.push(message);
    config.set('pathways', { ...previous, dispatch_test: {
        inputParameters: {}, defaultInputParameters, rootResolver,
    } });
    t.teardown(() => {
        config.set('pathways', previous);
        logger.info = info;
        delete requestState['dispatch-child'];
        delete requestState['another-child'];
    });
    return logs;
}

for (const mode of ['async', 'stream']) {
    test.serial(`inherited ${mode} preserves a synchronous memory result without logging it`, async t => {
        const memory = JSON.stringify({ memorySelf: 'Private memory must never become a request ID' });
        const child = { requestId: 'dispatch-child' };
        const logs = setup(t, async (_, args, context) => {
            t.true(args[mode]);
            context.pathwayResolver = child;
            return { result: memory };
        });
        const merged = [];
        const result = await callPathway('dispatch_test', { [mode]: true }, {
            requestId: 'parent', mergeResolver: resolver => merged.push(resolver),
        });
        t.is(result, memory);
        t.deepEqual(merged, [child]);
        t.false(logs.some(message => String(message).includes('Private memory')));
        t.false(logs.some(message => String(message).includes('starting async')));
    });
}

test.serial('dispatch uses processed defaults and runs the registered child once before merging', async t => {
    const order = [];
    const child = { requestId: 'dispatch-child' };
    const childArgs = { value: 'work' };
    setup(t, async (_, args, context) => {
        t.true(args.async);
        context.pathwayResolver = child;
        requestState[child.requestId] = { args: childArgs, resolver: async received => {
            t.is(received, childArgs);
            t.true(requestState[child.requestId].started);
            order.push('execute');
        } };
        return { result: child.requestId };
    }, { async: true });
    const result = await callPathway('dispatch_test', {}, {
        mergeResolver: received => { t.is(received, child); order.push('merge'); },
    });
    t.is(result, null);
    t.deepEqual(order, ['execute', 'merge']);
});

test.serial('a synchronous result cannot dispatch an unrelated registered request', async t => {
    setup(t, async (_, args, context) => {
        context.pathwayResolver = { requestId: 'dispatch-child' };
        requestState['another-child'] = { resolver: () => t.fail('Unrelated request executed') };
        return { result: 'another-child' };
    });
    t.is(await callPathway('dispatch_test', { stream: true }), 'another-child');
});

test.serial('falsy synchronous results are preserved', async t => {
    setup(t, async (_, args) => ({ result: args.value }));
    for (const value of [false, 0, '']) {
        t.is(await callPathway('dispatch_test', { async: true, value }), value);
    }
});
