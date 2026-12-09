import test from 'ava';
import { EventEmitter } from 'node:events';
import { WeeklyCostLimits, POLICY_TTL_MS, BUDGET_REFRESH_INTERVAL_MS } from '../../../lib/WeeklyCostLimits.js';
import { createWeeklyCostMiddleware } from '../../../server/rest/weeklyCostMiddleware.js';

const turn = () => new Promise(setImmediate);
const gate = () => {
    let release;
    const promise = new Promise(resolve => { release = resolve; });
    return { promise, release };
};
function fixture(t) {
    let now = new Date('2026-09-28T12:00:00Z');
    const counts = { mongo: 0, redis: 0 };
    const limits = new WeeklyCostLimits({ defaultWeeklyUsd: 500, autoFlush: false, now: () => now,
        getUri: () => 'mongodb://test/admission', getRedisUri: () => 'redis://test',
        createClient: () => { counts.mongo++; throw new Error('unexpected Mongo connection'); },
        createRedis: () => { counts.redis++; throw new Error('unexpected Redis connection'); },
    });
    t.teardown(async () => {
        limits.closed = true;
        clearImmediate(limits.budgetRefreshScheduled);
        await Promise.allSettled(limits.budgetRefreshJobs);
    });
    const policy = (cap = 500) => limits.policies.set('key', {
        weeklyUsd: cap, anchorAt: new Date('2026-09-28T00:00:00Z'), validUntil: +now + POLICY_TTL_MS,
    });
    return { limits, counts, policy, advance: ms => { now = new Date(+now + ms); } };
}

test('cold middleware reaches the handler before any shared I/O or event-loop turn', async t => {
    const f = fixture(t), req = { cortexApiKeyId: 'key', body: {} }, res = new EventEmitter();
    let reached = false, nextTurn = false;
    const immediate = setImmediate(() => { nextTurn = true; });
    try {
        await createWeeklyCostMiddleware(f.limits)(req, res, () => { reached = true; });
        t.true(reached); t.false(nextTurn);
        t.deepEqual(f.counts, { mongo: 0, redis: 0 });
        t.is(req.weeklyCostBudget.periodId, null);
        t.is(req.weeklyCostBudget.weeklyUsd, 500);
    } finally { clearImmediate(immediate); }
});

test('cold, warm and expired admissions finish while a background read remains stalled', async t => {
    for (const mode of ['cold', 'warm', 'expired']) {
        const f = fixture(t), blocked = gate(); let reads = 0;
        if (mode !== 'cold') f.policy();
        if (mode === 'expired') f.advance(POLICY_TTL_MS);
        f.limits.sharedBudget = async () => { reads++; await blocked.promise; };
        try {
            await f.limits.admit('key'); await turn();
            t.is(reads, 1);
            const jobs = [...f.limits.budgetRefreshJobs];
            let finished = false; jobs[0].then(() => { finished = true; });
            const budgets = await Promise.all(Array.from({ length: 100 }, () => f.limits.admit('key')));
            t.is(budgets.length, 100); t.false(finished); t.is(reads, 1);
            t.deepEqual(f.counts, { mongo: 0, redis: 0 });
        } finally { blocked.release(); await Promise.allSettled(f.limits.budgetRefreshJobs); }
    }
});

test('known exhausted caps reject immediately even while refresh is stalled', async t => {
    const f = fixture(t), blocked = gate(); f.policy(0);
    f.limits.sharedBudget = () => blocked.promise;
    try {
        await t.throwsAsync(() => f.limits.admit('key'), { code: 'weekly_cost_limit_exceeded' });
        await turn();
        await t.throwsAsync(() => f.limits.admit('key'), { code: 'weekly_cost_limit_exceeded' });
        t.deepEqual(f.counts, { mongo: 0, redis: 0 });
    } finally { blocked.release(); await Promise.allSettled(f.limits.budgetRefreshJobs); }
});

test('pending completion charges enforce the local cap before persistence finishes', async t => {
    const f = fixture(t), blocked = gate(); f.policy();
    f.limits.sharedBudget = async () => {};
    f.limits.debits.save = () => blocked.promise;
    f.limits.applyDebit = async () => {};
    const req = { weeklyCostBudget: await f.limits.admit('key') };
    const recording = f.limits.record(req, { model: 'unknown', input_tokens: 100_000_000 });
    try {
        const error = await t.throwsAsync(() => f.limits.admit('key'), { code: 'weekly_cost_limit_exceeded' });
        t.is(error.budget.spentMicros, 500_000_000);
    } finally { blocked.release(); await recording; }
});

test('cold admission allows first, then enforces a learned cap and refreshes denied keys', async t => {
    const f = fixture(t); let reads = 0;
    f.limits.sharedBudget = async () => { reads++; f.policy(reads === 1 ? 0 : null); };
    t.is((await f.limits.admit('key')).weeklyUsd, 500);
    await turn(); await Promise.all(f.limits.budgetRefreshJobs);
    await t.throwsAsync(() => f.limits.admit('key'), { code: 'weekly_cost_limit_exceeded' });
    f.advance(BUDGET_REFRESH_INTERVAL_MS);
    f.limits.refreshActiveBudgets(); await turn(); await Promise.all(f.limits.budgetRefreshJobs);
    t.is((await f.limits.admit('key')).weeklyUsd, null); t.is(reads, 2);
});

test('refreshes are coalesced, bounded and stop polling idle keys', async t => {
    const f = fixture(t), blocked = gate(); let reads = 0;
    f.limits.sharedBudget = async () => { reads++; await blocked.promise; };
    try {
        await Promise.all(Array.from({ length: 20 }, (_, i) => f.limits.admit(`key-${i}`)));
        await turn(); t.is(reads, 4);
        blocked.release();
        for (let i = 0; i < 10 && f.limits.budgetRefreshQueue.size; i++) await turn();
        await Promise.all(f.limits.budgetRefreshJobs); t.is(reads, 20);
        f.limits.refreshActiveBudgets(); await turn(); t.is(reads, 20);
        f.advance(POLICY_TTL_MS); f.limits.refreshActiveBudgets(); await turn();
        t.is(reads, 20); t.is(f.limits.activeBudgets.size, 0);
    } finally { blocked.release(); }
});

test('an expired cached policy rolls the week locally without waiting for a refresh', async t => {
    const f = fixture(t); f.policy(1); f.limits.sharedBudget = async () => {};
    const old = await f.limits.admit('key'); f.limits.localSpend.set(old.periodId, 1_000_000);
    f.advance(7 * 86_400_000);
    const next = await f.limits.admit('key');
    t.not(next.periodId, old.periodId); t.is(next.spentMicros, 0); t.is(next.weeklyUsd, 1);
    t.deepEqual(f.counts, { mongo: 0, redis: 0 });
});
