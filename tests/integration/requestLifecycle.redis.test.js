import test from 'ava';
import { fork, spawn } from 'node:child_process';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';

const localTest = process.env.CORTEX_TEST_LOCAL_REDIS === '1' ? test.serial : test.skip;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function message(child, predicate) {
    return new Promise((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); child.off('message', listener); child.off('exit', exited); };
        const exited = code => { cleanup(); reject(new Error(`Replica exited (${code}): ${child.diagnostics || ''}`)); };
        const timer = setTimeout(() => { cleanup(); reject(new Error(`Replica message timed out: ${child.diagnostics || ''}`)); }, 10000);
        const listener = value => {
            if (!predicate(value)) return;
            cleanup(); resolve(value);
        };
        child.on('message', listener);
        child.once('exit', exited);
    });
}

async function command(child, command, requestId, options = {}) {
    const id = randomUUID();
    const response = message(child, value => value.id === id);
    child.send({ id, command, requestId, ...options });
    return (await response).results;
}

localTest('real Redis replays terminal output on another replica after full owner state retirement', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'cortex-lifecycle-'));
    const socket = join(dir, 'redis.sock');
    // The real resolver's Keyv adapter requires a Redis URL, so use a private
    // loopback listener as well as the socket used to detect server readiness.
    const listener = createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    const redis = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(port), '--unixsocket', socket, '--unixsocketperm', '700',
        '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
    const workers = [];
    t.teardown(async () => {
        for (const child of workers) {
            if (child.exitCode !== null || child.signalCode !== null) continue;
            const exit = once(child, 'exit'); child.kill('SIGTERM'); await exit;
        }
        const exit = once(redis, 'exit'); redis.kill('SIGTERM'); await exit;
        await rm(dir, { recursive: true, force: true });
    });
    for (let attempt = 0; attempt < 100; attempt++) {
        try { await access(socket); break; } catch { await sleep(20); }
    }
    for (let i = 0; i < 2; i++) {
        const child = fork(fileURLToPath(new URL('../fixtures/requestCancellationWorker.mjs', import.meta.url)), [], {
            env: { PATH: process.env.PATH, NODE_ENV: 'test', OPENAI_API_KEY: 'test-only', STORAGE_CONNECTION_STRING: `redis://127.0.0.1:${port}` },
            stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        });
        workers.push(child);
        child.diagnostics = '';
        child.stderr.on('data', data => { child.diagnostics = (child.diagnostics + data).slice(-4000); });
        await message(child, value => value.ready);
    }
    const requestId = randomUUID();
    await command(workers[0], 'registerResult', requestId);
    t.is((await command(workers[0], 'stats')).pendingRequests, 1);
    const terminal = () => message(workers[1], value => value.progress?.requestId === requestId && value.progress.progress === 1);
    const first = terminal();
    await command(workers[1], 'subscribe', requestId);
    const original = (await first).progress;
    t.is(JSON.parse(original.data), `output-${requestId}`);
    const stats = await command(workers[0], 'stats');
    t.is(stats.requestEntries, 0);
    t.is(stats.abortHooks, 0);
    t.is(stats.executions, 1);
    const replay = terminal();
    await command(workers[1], 'subscribe', requestId);
    t.deepEqual((await replay).progress, original);
    t.is((await command(workers[0], 'stats')).executions, 1);
    t.is((await command(workers[1], 'stats')).requestEntries, 0);

    // Exercise dev's tombstone lookup with the real registration/router path.
    // Cancellation and expiry during Redis IO must not revive a captured resolver.
    for (const mode of ['tombstone', 'cancelLocal', 'expirePending', 'success']) {
        const id = randomUUID();
        if (mode === 'tombstone') await command(workers[1], 'cancel', id);
        await command(workers[0], 'registerResult', id, { deadline: true });
        if (mode === 'cancelLocal' || mode === 'expirePending') {
            await command(workers[0], 'delayStartup', id);
            const waiting = message(workers[0], value => value.startupWaiting === id);
            const starting = command(workers[0], 'subscribe', id);
            await waiting;
            await command(workers[0], mode, id);
            await command(workers[0], 'resumeStartup', id);
            await starting;
        } else {
            const done = mode === 'success'
                ? message(workers[0], value => value.progress?.requestId === id && value.progress.progress === 1) : null;
            await command(workers[0], 'subscribe', id);
            if (done) t.is(JSON.parse((await done).progress.data), `output-${id}`);
        }
        const after = await command(workers[0], 'stats');
        t.is(after.executions, mode === 'success' ? 2 : 1, `${mode}: dispatch count`);
        t.is(after.requestEntries, 0, `${mode}: retired registry`);
        t.is(after.abortHooks, 0, `${mode}: retired abort hooks`);
    }
});
