import test from 'ava';
import { armRequestDeadline, clearRequestDeadline, cancelLocalRequest, bindRequestAdmission, getRequestCancelReason, getRequestCancelMessage } from '../../../server/requestCancellation.js';

test('cancellation does not create forwarding-blocking placeholders on other instances', t => {
    const state = {};
    t.false(cancelLocalRequest('remote', state));
    t.deepEqual(state, {});
});
test('deadline aborts a registered request even if its client disappears', async t => {
    let aborted = false;
    const state = { request: { abortRequest() { aborted = true; } } };
    armRequestDeadline('request', Date.now() + 20, state);
    await new Promise(resolve => setTimeout(resolve, 40));
    t.true(aborted);
    t.true(state.request.canceled);
    clearRequestDeadline('request', state);
});
test('successful completion clears the deadline without canceling work', async t => {
    const state = { request: {} };
    armRequestDeadline('request', Date.now() + 20, state);
    clearRequestDeadline('request', state);
    await new Promise(resolve => setTimeout(resolve, 40));
    t.falsy(state.request.canceled);
    t.falsy(state.request.deadlineTimer);
});
test('expired and malformed deadlines fail before execution', t => {
    const state = {};
    for (const value of ['invalid', 0, Date.now() + 25 * 3600000, Date.now() - 1]) {
        t.throws(() => armRequestDeadline('request', value, state));
    }
    t.true(state.request.canceled);
});

import { EventEmitter } from 'node:events';
import { bindRequestCancellation } from '../../../server/requestCancellation.js';
import { requestState } from '../../../server/requestState.js';
import { fulfillWithTimeout } from '../../../lib/promiser.js';
test('HTTP disconnect cancels live work; completed body and response do not', t => {
    const req = new EventEmitter(), res = new EventEmitter();
    const requestId = 'disconnect-unit';
    let aborted = 0;
    requestState[requestId] = { abortRequest: () => aborted++ };
    const unbind = bindRequestCancellation({ req, res, requestId });
    req.emit('close');
    t.is(aborted, 0);
    res.writableEnded = true;
    res.emit('close');
    t.is(aborted, 0);
    res.writableEnded = false;
    res.emit('close');
    // Use a fresh binding because EventEmitter.once consumes a normal close.
    unbind();
    const unbind2 = bindRequestCancellation({ req, res, requestId });
    res.emit('close');
    t.is(aborted, 1);
    t.true(requestState[requestId].canceled);
    unbind2();
    t.is(res.listenerCount('close'), 0);
    delete requestState[requestId];
    t.false(cancelLocalRequest('unknown'));
    t.false(Object.hasOwn(requestState, 'unknown'));
});

test('deadline invokes cancellation rather than only rejecting the wrapper', async t => {
    let aborts = 0;
    await t.throwsAsync(fulfillWithTimeout(new Promise(() => {}), 0.005, () => aborts++), { message: /timed out/ });
    t.is(aborts, 1);
});

test('admission timeout records timeout reason and notifies onTimeout once', async t => {
    const state = { req: {} };
    let released = 0;
    const timeouts = [];
    bindRequestAdmission('req', async () => { released++; }, 15, state, {
        timeoutMessage: 'Custom timeout message',
        onTimeout: (id, message) => timeouts.push({ id, message }),
    });
    t.true(Number.isFinite(state.req.admissionDeadline));
    await new Promise(resolve => setTimeout(resolve, 40));
    t.true(state.req.canceled);
    t.is(getRequestCancelReason('req', null, state), 'timeout');
    t.is(getRequestCancelMessage('req', null, state), 'Custom timeout message');
    t.is(released, 1);
    t.deepEqual(timeouts, [{ id: 'req', message: 'Custom timeout message' }]);
});

test('manual cancellation clears admission timer without firing onTimeout', async t => {
    const state = { req: {} };
    let released = 0;
    let timeouts = 0;
    bindRequestAdmission('req', async () => { released++; }, 15, state, {
        onTimeout: () => { timeouts++; },
    });
    cancelLocalRequest('req', state, { reason: 'user' });
    await new Promise(resolve => setTimeout(resolve, 40));
    t.is(getRequestCancelReason('req', null, state), 'user');
    t.is(released, 1);
    t.is(timeouts, 0);
});
