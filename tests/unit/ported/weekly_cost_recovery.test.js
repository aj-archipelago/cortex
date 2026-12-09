// Run with MONGOD_BINARY=/path/to/mongod; services bind only to this test's
// loopback port and private Redis socket. No shared service is used or cleared.
import test from 'ava';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { MongoClient } from 'mongodb';
import Redis from 'ioredis';
import { WeeklyCostLimits } from '../../../lib/WeeklyCostLimits.js';

const mongod = process.env.MONGOD_BINARY || 'mongod';
const redisBinary = process.env.REDIS_SERVER_BINARY || 'redis-server';
const available = [mongod, redisBinary].every(binary => spawnSync(binary, ['--version'], { stdio: 'ignore' }).status === 0);
const integration = available ? test.serial : test.skip;

integration('real Mongo and Redis: durable concurrent debits, journal recovery, lost replies and stale snapshots', async t => {
    t.timeout(60_000);
    const directory = await mkdtemp(join(tmpdir(), 'cost-recovery-'));
    const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
    const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
    const mongo = spawn(mongod, ['--dbpath', directory, '--port', String(port), '--bind_ip', '127.0.0.1', '--quiet'], { stdio: 'ignore' });
    const socket = join(directory, 'redis.sock');
    const redisProcess = spawn(redisBinary, ['--port', '0', '--unixsocket', socket, '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
    const uri = `mongodb://127.0.0.1:${port}/budget_recovery`;
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000 });
    const redis = new Redis({ path: socket, retryStrategy: () => 20 }); redis.on('error', () => {});
    const workers = [];
    try {
        await client.connect(); if (redis.status !== 'ready') await once(redis, 'ready');
        const db = client.db();
        const build = () => {
            const worker = new WeeklyCostLimits({ getUri: () => uri, getRedisUri: () => 'isolated', autoFlush: false,
                createRedis: () => new Redis({ path: socket, lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 0 }),
                createClient: () => ({ connect: async () => {}, close: async () => {}, db: () => db }),
                journalDirectory: () => join(directory, 'outbox'),
                getModels: () => ({ model: { metadata: { pricing: { input: 5 } } } }),
            });
            workers.push(worker); return worker;
        };
        const first = build(), key = 'integration-key';
        const budget = await first.sharedBudget(key);
        const charge = (worker, id, tokens = 1) => worker.record({ weeklyCostBudget: budget }, { request_id: id, model: 'model', input_tokens: tokens });
        await Promise.all(Array.from({ length: 5 }, (_, i) => (async () => {
            const worker = i ? build() : first;
            for (let j = 0; j < 210; j++) await charge(worker, `charge-${i}-${j}`);
            await charge(worker, 'duplicate');
        })()));
        await first.flush();
        await redis.del(`${first.counterKey(budget.periodId)}:snapshot-lock`);
        await first.flush();
        t.is((await first.sharedBudget(key)).spentMicros, 5255);
        t.is(await db.collection('api_key_cost_debits').countDocuments(), 1051);

        // An insert reply can disappear after Mongo committed it. A new process
        // restores the persistent journal and still applies exactly one charge.
        const originalDatabase = first.debits.database;
        first.debits.database = async () => { throw new Error('Mongo unavailable'); };
        await charge(first, 'journal', 2);
        first.debits.database = originalDatabase;
        const fresh = build(); await fresh.flush();
        t.is((await fresh.sharedBudget(key)).spentMicros, 5265);

        // Snapshot succeeds, but the worker dies before acknowledging the queue.
        await redis.del(`${first.counterKey(budget.periodId)}:snapshot-lock`);
        const complete = fresh.debits.complete.bind(fresh.debits);
        fresh.debits.complete = async () => { throw new Error('crash before ack'); };
        await t.throwsAsync(() => fresh.flush()); fresh.debits.complete = complete;
        await redis.flushdb();
        const restored = build(); await restored.flush();
        t.is((await restored.sharedBudget(key)).spentMicros, 5265);

        // Competing snapshots after a Redis reset must use a durable revision,
        // since equal request counts can represent entirely different charges.
        await charge(first, 'old-generation', 3);
        await redis.del(`${first.counterKey(budget.periodId)}:snapshot-lock`);
        let release, paused; const gate = new Promise(resolve => { release = resolve; });
        const entered = new Promise(resolve => { paused = resolve; }); let hold = true;
        first.database = async () => ({ collection(name) {
            const collection = db.collection(name);
            if (name !== 'api_key_cost_periods') return collection;
            return new Proxy(collection, { get(target, property) {
                if (property === 'bulkWrite') return async (...args) => {
                    if (hold) { hold = false; paused(); await gate; }
                    return target.bulkWrite(...args);
                };
                return typeof target[property] === 'function' ? target[property].bind(target) : target[property];
            } });
        } });
        const writing = first.flushSnapshots(); await entered;
        await redis.flushdb();
        const winner = build(); await charge(winner, 'new-generation', 4); await winner.flushSnapshots();
        release(); await writing;
        await redis.del(`${first.counterKey(budget.periodId)}:snapshot-lock`);
        await winner.flush();
        await redis.flushdb();
        t.is((await build().sharedBudget(key)).spentMicros, 5300);
        t.is(await db.collection('api_key_cost_debits').countDocuments({ state: 'pending' }), 0);
        const indexes = await db.collection('api_key_cost_debits').indexes();
        t.true(indexes.some(index => index.expireAfterSeconds === 0));
        const canary = await new Promise((resolve, reject) => execFile(process.execPath,
            ['scripts/verify-weekly-cost-recovery.js'], { timeout: 15_000,
                env: { ...process.env, MONGO_URI: uri, COST_LIMIT_REDIS_URL: socket,
                    COST_LIMIT_OUTBOX_DIR: join(directory, 'canary-journal') },
            }, (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout))));
        t.true(canary.passed); t.true(canary.journalConfigured);
    } finally {
        await Promise.allSettled(workers.map(worker => worker.close()));
        redis.disconnect(); await client.close();
        for (const child of [redisProcess, mongo]) if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); }
        await rm(directory, { recursive: true, force: true });
    }
});
