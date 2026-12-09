import test from 'ava';
import {
    getPendingCallbackCount,
    recordClientToolHeartbeat,
    resolveClientToolCallback,
    waitForClientToolResult,
} from '../../../server/clientToolCallbacks.js';

const requestId = 'heartbeat-test-request';

test.serial('client tool wait fails fast when no heartbeat arrives', async t => {
    const toolCallbackId = `no-heartbeat-${Date.now()}`;

    const waitPromise = waitForClientToolResult(toolCallbackId, requestId, {
        maxTimeoutMs: 1000,
        initialHeartbeatTimeoutMs: 100,
        heartbeatStaleMs: 1000,
        checkEveryMs: 20,
    });

    const error = await t.throwsAsync(waitPromise);
    t.regex(error.message, /CLIENT_TOOL_HEARTBEAT_TIMEOUT/);
    t.regex(error.message, /unconfirmed, not necessarily failed/);
    t.is(getPendingCallbackCount(), 0);
});

test.serial('client tool wait resolves while heartbeat monitoring is enabled', async t => {
    const toolCallbackId = `heartbeat-result-${Date.now()}`;
    const waitPromise = waitForClientToolResult(toolCallbackId, requestId, {
        maxTimeoutMs: 1000,
        initialHeartbeatTimeoutMs: 200,
        heartbeatStaleMs: 500,
        checkEveryMs: 20,
    });

    await recordClientToolHeartbeat(toolCallbackId, requestId);

    const result = {
        success: true,
        data: { message: 'ok' },
        error: null,
    };
    await resolveClientToolCallback(toolCallbackId, result);

    t.deepEqual(await waitPromise, result);
    t.is(getPendingCallbackCount(), 0);
});

const { __testables } = await import('../../../server/clientToolCallbacks.js');
const { cancelLocalRequest } = await import('../../../server/requestCancellation.js');
const remote = await import('../../../server/clientToolCallbacks.js?remote-test');

test.serial('the owner claims one browser and acknowledges identical result retries across instances', async t => {
    const publisher = { publish: async (channel, message) => {
        await Promise.all([__testables.handleMessage(channel, message), remote.__testables.handleMessage(channel, message)]);
        return 2;
    } };
    __testables.setPublisher(publisher);
    remote.__testables.setPublisher(publisher);
    try {
        const waiting = remote.waitForClientToolResult('cross-instance', 'owner-request', 10000);
        t.true(await recordClientToolHeartbeat('cross-instance', 'owner-request', 'tab-a'));
        t.false(await remote.recordClientToolHeartbeat('cross-instance', 'wrong-request', 'tab-a'));
        t.false(await remote.recordClientToolHeartbeat('cross-instance', 'owner-request', 'tab-b'));
        const result = { success: true, data: { operationId: 'op-1' } };
        t.true(await resolveClientToolCallback('cross-instance', result, 'owner-request', 'tab-a'));
        t.deepEqual(await waiting, result);
        // The first HTTP acknowledgement may be lost; retrying must not execute again.
        t.true(await resolveClientToolCallback('cross-instance', result, 'owner-request', 'tab-a'));
        remote.__testables.setPublisher(null);
        t.false(await remote.resolveClientToolCallback('cross-instance', { success: true, data: 'changed' }, 'owner-request', 'tab-a'));
        t.false(await remote.recordClientToolHeartbeat('cross-instance', 'owner-request', 'tab-a'));
        t.is(__testables.getAcknowledgementCount(), 0);
    } finally {
        __testables.setPublisher(null); remote.__testables.setPublisher(null);
    }
});

test.serial('publication without an owning acknowledgement never grants execution', async t => {
    const { default: sinon } = await import('sinon');
    const clock = sinon.useFakeTimers();
    __testables.setPublisher({ publish: async () => 10 });
    try {
        const result = recordClientToolHeartbeat('missing-owner', 'request', 'tab');
        await clock.tickAsync(2501);
        t.false(await result);
        t.is(__testables.getAcknowledgementCount(), 0);
    } finally { __testables.setPublisher(null); clock.restore(); }
});

test.serial('cancellation withdraws a client command so a late browser cannot execute it', async t => {
    const waiting = waitForClientToolResult('canceled-command', 'cancel-request', 10000).catch(error => error);
    cancelLocalRequest('cancel-request');
    t.regex((await waiting).message, /canceled/);
    t.false(await recordClientToolHeartbeat('canceled-command', 'cancel-request', 'late-tab'));
    t.is(getPendingCallbackCount(), 0);
});

test.serial('cancellation is safe before the marker publisher attaches its result waiter', async t => {
    const { spawnSync } = await import('node:child_process');
    const callbackModule = new URL('../../../server/clientToolCallbacks.js', import.meta.url).href;
    const cancellationModule = new URL('../../../server/requestCancellation.js', import.meta.url).href;
    const script = `
        const { waitForClientToolResult } = await import(${JSON.stringify(callbackModule)});
        const { cancelLocalRequest } = await import(${JSON.stringify(cancellationModule)});
        const waiting = waitForClientToolResult('canceled-before-await', 'cancel-publishing', 10000);
        cancelLocalRequest('cancel-publishing');
        await new Promise(resolve => setTimeout(resolve, 20));
        try { await waiting; process.exitCode = 2; }
        catch (error) { if (!error.message.includes('canceled')) process.exitCode = 3; }
    `;
    const child = spawnSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', script], {
        encoding: 'utf8', env: { ...process.env, STORAGE_CONNECTION_STRING: '' }, timeout: 10000,
    });
    t.is(child.status, 0, child.stderr);
});
