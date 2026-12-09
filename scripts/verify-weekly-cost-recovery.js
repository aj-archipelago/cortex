// Explicit operator canary. Uses the slot's configured services, synthetic
// usage and a fresh non-authenticating key ID. Cleans up only its own records.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { WeeklyCostLimits, LIMITS_COLLECTION, USAGE_COLLECTION } from '../lib/WeeklyCostLimits.js';
import { DEBITS_COLLECTION } from '../lib/WeeklyCostDebitStore.js';

const apiKeyId = `budget-canary-${randomUUID()}`;
const workers = [];
const build = () => {
    const worker = new WeeklyCostLimits({ autoFlush: false,
        getModels: () => ({ canary: { metadata: { pricing: { input: 1 } } } }),
    });
    workers.push(worker); return worker;
};
let budget, db, redis, releaseAdmission;
try {
    const first = build();
    const sharedBudget = first.sharedBudget.bind(first);
    const blocked = new Promise(resolve => { releaseAdmission = resolve; });
    first.sharedBudget = async (...args) => { await blocked; return sharedBudget(...args); };
    const started = performance.now();
    const cold = await first.admit(apiKeyId);
    const coldAdmissionMs = performance.now() - started;
    assert.equal(cold.periodId, null);
    assert.equal(first.connection, null);
    assert.equal(first.redisClient, undefined);
    await new Promise(setImmediate);
    assert.equal(first.budgetRefreshJobs.size, 1);
    const repeated = performance.now();
    for (let i = 0; i < 100; i++) await first.admit(apiKeyId);
    const stalledRefreshAdmissionsMs = performance.now() - repeated;
    assert.equal(first.connection, null);
    assert.equal(first.budgetRefreshJobs.size, 1);
    releaseAdmission(); await Promise.all(first.budgetRefreshJobs);
    first.sharedBudget = sharedBudget;
    db = await first.database(); redis = await first.readyRedis();
    budget = await first.sharedBudget(apiKeyId);
    const original = redis.eval.bind(redis); let loseReply = true;
    redis.eval = async (script, ...args) => {
        const result = await original(script, ...args);
        if (loseReply && script.includes('HINCRBY')) { loseReply = false; throw new Error('Canary lost increment acknowledgement'); }
        return result;
    };
    const usage = { request_id: randomUUID(), model: 'canary', input_tokens: 500 };
    await first.record({ weeklyCostBudget: cold }, usage);
    assert.equal(first.pendingDebits.size, 1);
    const event = [...first.pendingDebits.values()][0];
    const second = build(); await second.applyDebit(event); await second.flushSnapshots();
    assert.equal((await second.sharedBudget(apiKeyId)).spentMicros, 500);
    // Duplicate callback after settlement must not charge again.
    await second.record({ weeklyCostBudget: budget }, usage);
    assert.equal((await second.sharedBudget(apiKeyId)).spentMicros, 500);
    await redis.del(first.counterKey(budget.periodId)); // only the synthetic key's counter
    assert.equal((await first.sharedBudget(apiKeyId)).spentMicros, 500);
    assert.equal(first.pendingDebits.size, 0);
    assert.equal((await db.collection(DEBITS_COLLECTION).findOne({ _id: event._id })).state, 'complete');
    console.log(JSON.stringify({ canary: 'weekly-cost-recovery', passed: true,
        checks: ['cold admission before I/O', '100 admissions during stalled refresh', 'cold-admission debit',
            'lost increment reply', 'duplicate callback', 'counter restoration', 'durable checkpoint'],
        coldAdmissionMs, stalledRefreshAdmissionsMs,
        journalConfigured: Boolean(first.debits.directory()), estimatedSpendMicros: 500 }));
} finally {
    releaseAdmission?.();
    for (const worker of workers) {
        worker.closed = true; clearImmediate(worker.budgetRefreshScheduled);
        await Promise.allSettled(worker.budgetRefreshJobs);
    }
    // Do not drain the shared queue during this operator check.
    if (db && redis && budget) {
        const rows = await db.collection(DEBITS_COLLECTION).find({ apiKeyId }).toArray();
        const first = workers[0];
        const keys = [first.counterKey(budget.periodId), `${first.counterKey(budget.periodId)}:snapshot-lock`,
            `${first.prefix()}policy:${apiKeyId}`, ...rows.map(row => first.receiptKey(budget.periodId, row._id))];
        for (const key of keys) await redis.del(key);
        await db.collection(DEBITS_COLLECTION).deleteMany({ apiKeyId });
        await db.collection(USAGE_COLLECTION).deleteOne({ _id: budget.periodId });
        await db.collection(LIMITS_COLLECTION).deleteOne({ _id: apiKeyId });
        for (const row of rows) await first.debits.removeJournal(row._id);
    }
    for (const worker of workers) { worker.redisClient?.disconnect(); await worker.client?.close(); }
}
