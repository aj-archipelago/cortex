import test from 'ava';
import { executeAdmittedAgentRun } from '../../../lib/agentRunAdmission.js';
import { cancelLocalRequest, completeRequestAdmissions } from '../../../server/requestCancellation.js';
import { requestState } from '../../../server/requestState.js';
import pubsub from '../../../server/pubsub.js';

function fixture(t, timeout = 1) {
    const requestId = t.title;
    let releases = 0;
    const resolver = { requestId, pathway: { timeout } };
    const acquire = async () => async () => { releases++; };
    t.teardown(() => { completeRequestAdmissions(requestId); delete requestState[requestId]; });
    return { resolver, acquire, requestId, count: () => releases };
}

test('streaming agent holds its slot after initial model return until final progress', async t => {
    const f = fixture(t);
    await executeAdmittedAgentRun(f.resolver, { stream: true }, async () => 'initial stream', f.acquire);
    t.is(f.count(), 0);
    completeRequestAdmissions(f.requestId);
    completeRequestAdmissions(f.requestId);
    t.is(f.count(), 1);
});

test('streaming callbacks share root lifetime and cancellation releases every child once', async t => {
    const f = fixture(t);
    await executeAdmittedAgentRun(f.resolver, { stream: true }, async () => 'stream', f.acquire);
    await executeAdmittedAgentRun({ ...f.resolver, requestId: 'child', rootRequestId: f.requestId },
        { stream: true }, async () => 'child stream', f.acquire);
    t.is(f.count(), 0);
    cancelLocalRequest(f.requestId);
    t.true(requestState[f.requestId].canceled);
    t.is(f.count(), 2);
});

test('agent deadline cancels callbacks which outlive the initial streaming response', async t => {
    const f = fixture(t, 0.02);
    const events = [];
    const subId = await pubsub.subscribe('REQUEST_PROGRESS', (payload) => {
        if (payload?.requestProgress?.requestId === f.requestId) {
            events.push(payload.requestProgress);
        }
    });
    t.teardown(() => pubsub.unsubscribe(subId));
    await executeAdmittedAgentRun(f.resolver, { stream: true }, async () => 'stream', f.acquire);
    await new Promise(resolve => setTimeout(resolve, 40));
    t.true(requestState[f.requestId].canceled);
    t.is(requestState[f.requestId].cancelReason, 'timeout');
    t.is(f.count(), 1);
    t.is(events.length, 1);
    t.is(events[0].progress, 1);
    t.regex(events[0].error, /execution/i);
    t.true(JSON.parse(events[0].info).timedOut);
});

test('synchronous completion and streaming setup failure immediately release slots', async t => {
    const f = fixture(t);
    await executeAdmittedAgentRun(f.resolver, {}, async () => 'done', f.acquire);
    t.is(f.count(), 1);
    await t.throwsAsync(() => executeAdmittedAgentRun(f.resolver, { stream: true }, async () => { throw new Error('setup'); }, f.acquire));
    t.is(f.count(), 2);
});
