import test from 'ava';
import { createRequestProgressRouter } from '../../../lib/requestProgressRouter.js';
import pubsub from '../../../server/pubsub.js';
import subscriptions from '../../../server/subscriptions.js';
import { requestState } from '../../../server/requestState.js';
import { publishRequestProgress } from '../../../lib/redisSubscription.js';

function cluster(options = {}) {
    const events = [[], []];
    const states = [{}, {}];
    const routers = states.map((state, index) => createRequestProgressRouter({
        requestState: state,
        publishLocal: data => events[index].push(data),
        publishRemote: async data => events.forEach(list => list.push(data)),
        forwardSubscriptions: async ids => Promise.all(routers.map(router => router.handleSubscription(ids))),
        ...options,
    }));
    return { events, states, routers };
}

test('reconnect to another server bridges a running local request without executing it twice', async t => {
    const { events, states, routers } = cluster();
    let starts = 0;
    states[0].video = { resolver: () => starts++ };
    await routers[0].publishRequestProgressSubscription(['video']);
    t.false(states[0].video.useRedis);
    await routers[1].publishRequestProgressSubscription(['video']);
    await routers[0].publishRequestProgress({ requestId: 'video', progress: 1, data: 'saved-media-output' });
    t.is(starts, 1);
    t.true(states[0].video.useRedis);
    t.is(events[1][0].data, 'saved-media-output');
});

test('reconnect after completion replays the full terminal result on local or remote servers', async t => {
    const { events, states, routers } = cluster();
    let starts = 0;
    states[0].video = { resolver: () => starts++ };
    await routers[0].publishRequestProgressSubscription(['video']);
    const result = { requestId: 'video', progress: 1, data: 'output', info: 'metadata', error: '' };
    await routers[0].publishRequestProgress(result);
    delete states[0].video;
    await routers[1].publishRequestProgressSubscription(['video']);
    t.deepEqual(events[1], [result]);
    await routers[0].publishRequestProgressSubscription(['video']);
    t.deepEqual(events[0].at(-1), result);
    t.is(starts, 1);
    await routers[1].publishRequestProgressSubscription(['unrelated', '__proto__']);
    t.is(events[1].length, 1);
});

test('byte eviction preserves complete live output and bounds detached replay data', async t => {
    const events = [];
    const states = { first: { started: true }, second: { started: true }, large: { started: true } };
    const router = createRequestProgressRouter({ requestState: states, maxBytes: 180,
        publishLocal: data => events.push(data) });
    t.teardown(router.dispose);
    await router.publishRequestProgress({ requestId: 'first', progress: 1, data: 'a'.repeat(70) });
    await router.publishRequestProgress({ requestId: 'second', progress: 1, data: 'b'.repeat(70) });
    t.is(router.getStats().replayResults, 1);
    t.true(router.getStats().replayBytes <= 180);
    const output = { requestId: 'large', progress: 1, data: 'saved-output'.repeat(1000) };
    await router.publishRequestProgress(output);
    t.is(events.at(-1), output);
    t.is(output.data.length, 12000);
    t.is(router.getStats().replayResults, 1);
    for (const id of Object.keys(states)) delete states[id];
    events.length = 0;
    await router.publishRequestProgressSubscription(['first', 'large', 'second']);
    t.is(events.length, 1);
    t.is(events[0].data, 'b'.repeat(70));
});

test('replay owns a detached snapshot and expires without another publication', async t => {
    let now = 0;
    const events = [], states = { done: {} };
    const router = createRequestProgressRouter({ requestState: states, now: () => now,
        retentionMs: 100, publishLocal: data => events.push(data) });
    t.teardown(router.dispose);
    const result = { requestId: 'done', progress: 1, data: { value: 'original' } };
    await router.publishRequestProgress(result);
    result.data.value = 'mutated';
    delete states.done;
    await router.publishRequestProgressSubscription(['done']);
    t.is(events.at(-1).data.value, 'original');
    now = 101;
    router.sweep();
    t.deepEqual(router.getStats(), { replayBytes: 0, replayResults: 0 });
});

test('replacing a terminal result accounts bytes once and multibyte output uses UTF-8 size', async t => {
    const data = { requestId: 'id', progress: 1, data: 'مرحبا' };
    const bytes = Buffer.byteLength(JSON.stringify(data));
    const router = createRequestProgressRouter({ requestState: { id: {} }, maxBytes: bytes,
        publishLocal: () => {} });
    t.teardown(router.dispose);
    for (let i = 0; i < 10; i++) await router.publishRequestProgress(data);
    t.deepEqual(router.getStats(), { replayResults: 1, replayBytes: bytes });
    await router.publishRequestProgress({ ...data, data: data.data + 'ا' });
    t.deepEqual(router.getStats(), { replayResults: 0, replayBytes: 0 });
});

test('canceled registrations never start on a late or duplicate subscription', async t => {
    let starts = 0;
    const router = createRequestProgressRouter({ requestState: { canceled: { canceled: true, resolver: () => starts++ } },
        publishLocal: () => {} });
    t.teardown(router.dispose);
    await router.publishRequestProgressSubscription(['canceled', 'canceled']);
    t.is(starts, 0);
});

test('terminal replay expires and is bounded; errors can also be recovered', async t => {
    let time = 0;
    const { events, states, routers } = cluster({ now: () => time, retentionMs: 100, maxResults: 1 });
    for (const id of ['old', 'recent']) {
        states[0][id] = { started: true };
        await routers[0].publishRequestProgress({ requestId: id, progress: 1, error: 'provider failure' });
    }
    await routers[1].publishRequestProgressSubscription(['old']);
    t.is(events[1].length, 0);
    await routers[1].publishRequestProgressSubscription(['recent']);
    t.is(events[1][0].error, 'provider failure');
    time = 101;
    await routers[1].publishRequestProgressSubscription(['recent']);
    t.is(events[1].length, 1);
});

test.serial('real GraphQL iterator installs its listener before synchronous execution or terminal replay', async t => {
    const id = 'iterator-replay-test';
    requestState[id] = { resolver: () => publishRequestProgress({ requestId: id, progress: 1, data: 'result' }) };
    for (let i = 0; i < 2; i++) {
        const iterator = await subscriptions.requestProgress.subscribe(null, { requestIds: [id] });
        const next = await iterator.next();
        t.is(next.value.requestProgress.data, 'result');
        await iterator.return();
    }
    delete requestState[id];
    t.is(pubsub.ee.listenerCount('REQUEST_PROGRESS'), 0);
});
