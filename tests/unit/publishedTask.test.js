import test from 'ava';
import { createHmac } from 'node:crypto';
import { resolvePublishedTask } from '../../server/publishedTask.js';
import { publishedTaskSubject } from '../../lib/publishedTaskScope.js';

const args = {
    userId: 'Owner@Example.org',
    pathwayName: 'weekly_updates',
    text: 'six tickets',
    taskRequestId: 'd86d5704-62ab-48ea-a41a-cff2032250a2',
};
const binding = {
    bridgeToken: 'service-token',
    assistantId: 'assistant',
    ownerContextId: 'user',
};
const store = {
    isConfigured: () => true,
    findTaskPublication: async () => binding,
};
const services = (fetchImpl) => ({
    store,
    fetchImpl,
    pathwayManager: {
        getLatestPathways: async () => ({
            'owner@example.org': { weekly_updates: {} },
        }),
        getPathways: async () => [{ name: 'Email' }, { name: 'Headlines' }],
    },
    callback: 'https://concierge.example/api/agent-tools',
    pause: async () => {},
});
test('authenticated Workspace caller can run an override with the same input and raw result', async (t) => {
    const calls = [];
    const service = services(async (url, options) => {
        t.is(url.href, 'https://concierge.example/api/agent-tools');
        calls.push(JSON.parse(options.body));
        t.is(options.headers.Authorization, 'Bearer service-token');
        return Response.json(
            calls.length === 1
                ? { status: 'pending' }
                : {
                      status: 'completed',
                      result: '<img src="https://example.org/weekly.png">',
                  },
        );
    });
    const value = await resolvePublishedTask(
        args,
        { req: { headers: { 'ocp-apim-subscription-key': 'existing-key' } } },
        service,
    );
    t.true(value.result.startsWith('<img'));
    t.deepEqual(
        calls.map((c) => c.action),
        ['start', 'status'],
    );
    t.is(calls[0].receipt, calls[1].receipt);
    t.is(calls[0].text, args.text);
    t.false(JSON.stringify(calls).includes('existing-key'));
});
test('named results are independent and preserve the Workspace JSON envelope', async (t) => {
    const receipts = [];
    const value = await resolvePublishedTask(
        { ...args, promptNames: ['*'] },
        { req: { headers: {} } },
        services(async (url, options) => {
            const call = JSON.parse(options.body);
            receipts.push(call.receipt);
            return Response.json({
                status: 'completed',
                result: call.promptNames[0],
            });
        }),
    );
    t.deepEqual(
        JSON.parse(value.result).map(({ promptName, result }) => [
            promptName,
            result,
        ]),
        [
            ['Email', 'Email'],
            ['Headlines', 'Headlines'],
        ],
    );
    t.is(new Set(receipts).size, 2);
});
test('only an absent binding permits legacy execution', async (t) => {
    const base = services(() => {
        throw Error('service unavailable');
    });
    t.is(
        await resolvePublishedTask(
            args,
            { req: { headers: {} } },
            {
                ...base,
                store: { ...store, findTaskPublication: async () => null },
            },
        ),
        null,
    );
    await t.throwsAsync(
        resolvePublishedTask(args, { req: { headers: {} } }, base),
        {
            message: 'service unavailable',
        },
    );
    await t.throwsAsync(
        resolvePublishedTask(
            { ...args, promptNames: ['Other'] },
            { req: { headers: {} } },
            base,
        ),
        { message: /No matching/ },
    );
});
test('async retries share a receipt for the original caller and return a pollable ID', async (t) => {
    const receipts = [];
    const deps = services(async (_, opts) => {
        receipts.push(JSON.parse(opts.body).receipt);
        return Response.json({ status: 'pending' });
    });
    for (const key of ['a', 'b', 'a']) {
        const value = await resolvePublishedTask(
            { ...args, waitForTask: false },
            { req: { headers: { authorization: key } } },
            deps,
        );
        t.is(JSON.parse(value.resultData).taskRequestId, args.taskRequestId);
    }
    t.is(receipts[0], receipts[2]);
    t.not(receipts[0], receipts[1]);
    const republished = {
        ...deps,
        store: {
            ...store,
            findTaskPublication: async () => ({
                ...binding,
                bridgeToken: 'new-service-token',
            }),
        },
    };
    await resolvePublishedTask(
        { ...args, waitForTask: false },
        { req: { headers: { authorization: 'a' } } },
        republished,
    );
    t.not(receipts[0], receipts[3]);
});
test('worker scope binds the publication, executing user, Assistant, invocation and expiry', async (t) => {
    const fields = [
        'endpoint',
        'a'.repeat(64),
        'task',
        'assistant',
        'user',
        Date.now() + 60000,
    ];
    const scope = JSON.stringify([
        ...fields,
        createHmac('sha256', binding.bridgeToken)
            .update(JSON.stringify(fields))
            .digest('hex'),
    ]);
    const variables = { entityId: 'assistant', contextId: 'task' };
    t.is(await publishedTaskSubject(scope, variables, store), 'user');
    await t.throwsAsync(
        publishedTaskSubject(scope, { ...variables, entityId: 'other' }, store),
    );
    await t.throwsAsync(
        publishedTaskSubject(scope, variables, {
            ...store,
            findTaskPublication: async () => null,
        }),
    );
});

test('published execution requires the API request context', async (t) => {
    await t.throwsAsync(
        resolvePublishedTask(
            args,
            {},
            services(() => t.fail()),
        ),
        { message: /require the HTTP API/ },
    );
});

test('a named call selects just the requested published Workspace prompt', async (t) => {
    const value = await resolvePublishedTask(
        { ...args, promptNames: ['Headlines'] },
        { req: { headers: {} } },
        services(async (_, options) => {
            const call = JSON.parse(options.body);
            t.deepEqual(call.promptNames, ['Headlines']);
            return Response.json({
                status: 'completed',
                result: 'One headline',
            });
        }),
    );
    t.deepEqual(
        JSON.parse(value.result).map((p) => p.promptName),
        ['Headlines'],
    );
});
