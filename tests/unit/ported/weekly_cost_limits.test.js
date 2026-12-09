import test from 'ava';
import { WeeklyCostLimits, budgetPeriod, estimateCostMicros, modelPricing, DEFAULT_WEEKLY_USD, getDefaultWeeklyUsd, POLICY_TTL_MS } from '../../../lib/WeeklyCostLimits.js';
import { budgetDatabase } from '../../helpers/budgetDatabase.js';
const key = '000000000001';
function fixture(options = {}) {
    const strings = new Map(), hashes = new Map(), expires = new Map();
    let now = new Date('2026-09-08T12:00:00Z'), mongoDown = false, redisDown = false;
    let mongoCalls = 0, redisCalls = 0, ambiguous = false;
    let mongoReadGate;
    let snapshotErrors = [];
    const snapshotBatchSizes = [];
    const mongoCheck = () => { mongoCalls++; if (mongoDown) throw new Error('Mongo offline'); };
    const redisCheck = key => { redisCalls++; if (redisDown) throw new Error('Redis offline'); if (expires.has(key) && expires.get(key) <= +now) { strings.delete(key); hashes.delete(key); expires.delete(key); } };
    const { db, tables } = budgetDatabase({
        beforeRead: async () => { mongoCheck(); if (mongoReadGate) await mongoReadGate; },
        beforeWrite: async () => { mongoCheck(); },
        bulkFailure: (_name, ops) => {
            snapshotBatchSizes.push(ops.length);
            return snapshotErrors.shift();
        },
    });
    const redis = {
        on() {}, disconnect() {},
        async get(k) { redisCheck(k); return strings.get(k) ?? null; },
        async set(k, value, ...args) {
            redisCheck(k);
            if (args.includes('NX') && strings.has(k)) return null;
            strings.set(k, value);
            if (args.includes('PX')) expires.set(k, +now + args[args.indexOf('PX') + 1]);
            return 'OK';
        },
        async hget(k, field) { redisCheck(k); return hashes.get(k)?.[field] ?? null; },
        async hgetall(k) { redisCheck(k); return { ...hashes.get(k) }; },
        async eval(script, count, ...input) {
            const keys = input.slice(0, count), args = input.slice(count), k = keys[0];
            keys.forEach(redisCheck);
            if (script.includes("'HEXISTS'")) {
                const hash = hashes.get(k);
                if (!hash || hash.generation !== args[0]) return 0;
                if (hash.baseRevision === args[2]) return 1;
                if (hash.baseRevision !== args[1] || args.slice(3).some(id => !hash['pending:' + id])) return 0;
                hash.baseRevision = args[2]; return 1;
            }
            if (script.includes("'DEL'")) {
                if (hashes.get(k)?.generation !== args[0]) return 0;
                return hashes.delete(k) ? 1 : 0;
            }
            if (script.includes('local result = {spent, 0}')) {
                const hash = hashes.get(k); if (!hash) return null;
                let total = Number(hash.spentMicros); const result = [hash.spentMicros, 0];
                keys.slice(1).forEach((seen, i) => {
                    const included = hash.generation && strings.get(seen) === hash.generation;
                    if (!included) total += Number(args[i]); result.push(included ? 1 : 0);
                });
                result[1] = String(total); return result;
            }
            if (script.includes("'HDEL'")) {
                const hash = hashes.get(k); if (!hash || hash.generation !== args[0]) return 0;
                let removed = 0;
                for (const id of args.slice(1)) if (hash['pending:' + id]) { delete hash['pending:' + id]; removed++; }
                hash.pendingDebits = String(Number(hash.pendingDebits || 0) - removed); return removed;
            }
            if (script.includes('HINCRBY')) {
                const hash = hashes.get(k);
                if (!hash || hash.generation !== args[3]) return [0, 0];
                if (strings.get(keys[1]) === args[3]) return [1, Number(hash.spentMicros)];
                if (Number(hash.pendingDebits || 0) >= Number(args[5])) return [2, 0];
                hash.spentMicros = String(Number(hash.spentMicros) + Number(args[0]));
                hash.requests = String(Number(hash.requests) + 1);
                hash.fallbackRequests = String(Number(hash.fallbackRequests) + Number(args[1]));
                hash['pending:' + args[2]] = '1'; hash.pendingDebits = String(Number(hash.pendingDebits || 0) + 1);
                strings.set(keys[1], args[3]); expires.set(keys[1], Number(args[4]));
                if (ambiguous) { ambiguous = false; throw new Error('lost acknowledgment'); }
                return [1, Number(hash.spentMicros)];
            }
            if (!hashes.has(k)) hashes.set(k, { spentMicros: String(args[0]), requests: String(args[1]), fallbackRequests: String(args[2]) });
            const hash = hashes.get(k);
            if (!hash.generation) {
                hash.generation = args[4]; hash.baseRevision = args[5]; hash.pendingDebits = String(keys.length - 1);
                keys.slice(1).forEach((seen, i) => { strings.set(seen, args[4]); hash['pending:' + args[i + 6]] = '1'; expires.set(seen, Number(args[3])); });
            }
            return hash.spentMicros;
        },
        pipeline() {
            const commands = [];
            const chain = { set(...args) { commands.push(() => redis.set(...args)); return chain; }, hgetall(...args) { commands.push(() => redis.hgetall(...args)); return chain; }, async exec() { return Promise.all(commands.map(async command => { try { return [null, await command()]; } catch (error) { return [error, null]; } })); } };
            return chain;
        },
    };
    const build = () => {
        const limits = new WeeklyCostLimits({ defaultWeeklyUsd: 500,
            getUri: () => 'mongodb://test/budgets', getRedisUri: () => 'redis://test', createRedis: () => redis,
            getModels: () => ({ test: { emulateOpenAIChatModel: 'model', metadata: { pricing: { input: 5, output: 30, cacheRead: 0.5 } } } }),
            now: () => now, autoFlush: false,
            createClient: () => ({ connect: async () => {}, close: async () => {}, db: () => db }),
            ...options,
        });
        // Accounting race tests explicitly refresh their view. Request-path
        // scheduling and eventual consistency are exercised in admission tests.
        limits.queueBudgetRefresh = () => {};
        limits.refreshAndAdmit = async apiKeyId => {
            try { await limits.sharedBudget(apiKeyId); }
            catch (error) { limits.degraded(error); }
            return limits.admit(apiKeyId);
        };
        return limits;
    };
    return { limits: build(), build, tables, hashes, strings, snapshotBatchSizes, snapshotErrors: errors => { snapshotErrors = errors; }, blockMongoReads: gate => { mongoReadGate = gate; }, advance: ms => { now = new Date(+now + ms); }, setNow: value => { now = new Date(value); }, mongoFail: value => { mongoDown = value; }, redisFail: value => { redisDown = value; }, ambiguous: () => { ambiguous = true; }, counts: () => ({ mongo: mongoCalls, redis: redisCalls }) };
}
const charge = async (limits, tokens = 1_000_000) => {
    const req = { weeklyCostBudget: await limits.refreshAndAdmit(key) };
    await limits.record(req, { model: 'model', input_tokens: tokens }); return req;
};
test('Argon and Carbon budget estimates use the event date and distinguish zero from missing writes', async t => {
    const { readFileSync } = await import('node:fs');
    const { models } = JSON.parse(readFileSync(new URL('../../../config/default.example.json', import.meta.url)));
    for (const name of ['gemini-4-argon', 'gemini-4-carbon']) {
        const f = fixture({ getModels: () => models });
        for (const [when, writes, expected, fallback] of [
            ['2027-01-11T23:59:59Z', 1_000_000, 8.2, false],
            ['2027-01-12T00:00:00Z', 1_000_000, 9.2, false],
            ['2027-01-12T00:00:00Z', 0, 4.2, false],
            ['2027-01-12T00:00:00Z', null, 4.2, true],
        ]) {
            f.setNow(when);
            const usage = { model: name, input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: writes };
            await f.limits.record({ weeklyCostBudget: await f.limits.refreshAndAdmit(key) }, usage);
            t.is(usage.estimated_cost_usd, expected);
            t.is(usage.cost_pricing_fallback, fallback);
            t.is(usage.cache_creation_input_tokens, writes);
        }
    }
});

test('configured default allowance anchors on the first background load', async t => {
    const f = fixture(); const budget = await f.limits.refreshAndAdmit(key);
    t.is(DEFAULT_WEEKLY_USD, null); t.is(budget.weeklyUsd, 500); t.is(budget.end.toISOString(), '2026-09-15T12:00:00.000Z');
});
test('explicit shared refresh uses Redis; completion charges have durable records', async t => {
    const f = fixture(); await f.limits.refreshAndAdmit(key); const before = f.counts();
    for (let i = 0; i < 20; i++) await f.limits.refreshAndAdmit(key);
    t.is(f.counts().mongo, before.mongo); t.is(f.counts().redis - before.redis, 20);
    for (let i = 0; i < 20; i++) await charge(f.limits);
    t.is(f.tables.get('api_key_cost_debits').size, 20);
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 100_000_000);
});

test('uses cache prices, upstream aliases and conservative unknown rates', t => {
    const pricing = modelPricing('upstream', { foo: { endpoints: [{ params: { model: 'upstream' } }], metadata: { pricing: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 } } } });
    t.false(pricing.fallback);
    t.is(estimateCostMicros({ input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 }, pricing.rates), 41_750_000);
    t.true(modelPricing('unknown', {}).fallback);
});
test('dated provider models use base prices while exact snapshot prices win', t => {
    const models = {
        base: { emulateOpenAIChatModel: 'gpt-example', metadata: { pricing: { input: 2, output: 8, cacheRead: 0.2 } } },
        unrelated: { emulateOpenAIChatModel: 'gpt-other', metadata: { pricing: { input: 100, output: 500 } } },
    };
    const aliased = modelPricing('gpt-example-2026-09-24', models);
    t.false(aliased.fallback); t.is(aliased.rates.input, 2); t.is(aliased.rates.output, 8); t.is(aliased.rates.cacheRead, 0.2);
    models.snapshot = { params: { model: 'gpt-example-2026-09-24' }, metadata: { pricing: { input: 3, output: 9 } } };
    t.is(modelPricing('gpt-example-2026-09-24', models).rates.input, 3);
    t.true(modelPricing('unknown-2026-09-24', models).fallback);
});
test('synthetic usage does not consume allowance or suppress late provider usage', async t => {
    const f = fixture();
    const req = { weeklyCostBudget: await f.limits.refreshAndAdmit(key) };
    await f.limits.record(req, { model: 'model', input_tokens: 1_000_000, output_tokens: 3_000_000, cost_usage_estimated: true });
    t.falsy(req.weeklyCostRecorded); t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 0);
    await f.limits.record(req, { model: 'model', input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 900 });
    await f.limits.record(req, { model: 'model', input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 900 });
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 1250);
});
test('charges callbacks once and rejects new requests at the cap', async t => {
    const f = fixture(); const req = await charge(f.limits, 100_000_000);
    await f.limits.record(req, { model: 'model', input_tokens: 100_000_000 });
    const error = await t.throwsAsync(() => f.limits.refreshAndAdmit(key)); t.is(error.code, 'weekly_cost_limit_exceeded'); t.is(error.budget.spentMicros, 500_000_000);
});
test('different workers share Redis spend; snapshots are absolute and retry-safe', async t => {
    const f = fixture(); const workers = Array.from({ length: 20 }, () => f.build());
    await Promise.all(workers.map(worker => charge(worker)));
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 100_000_000);
    await Promise.all(workers.map(worker => worker.flush()));
    t.is([...f.tables.get('api_key_cost_periods').values()][0].spentMicros, 100_000_000);
    f.advance(60_000); await Promise.all(workers.map(worker => worker.flush()));
    t.is([...f.tables.get('api_key_cost_periods').values()][0].spentMicros, 100_000_000);
});
test('reset is automatic; late completion stays in its admitted week', async t => {
    const f = fixture(); const old = { weeklyCostBudget: await f.limits.refreshAndAdmit(key) };
    f.setNow('2026-09-15T12:00:00Z'); const next = await f.limits.refreshAndAdmit(key);
    t.is(next.spentMicros, 0); t.not(next.periodId, old.weeklyCostBudget.periodId);
    await f.limits.record(old, { model: 'model', input_tokens: 100_000_000 });
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 0);
    t.is(budgetPeriod(old.weeklyCostBudget.start, new Date('2026-09-29T12:00:00Z')).end.toISOString(), '2026-10-06T12:00:00.000Z');
});
test('policy edits propagate after TTL without resetting spend; unlimited and zero work', async t => {
    const f = fixture(); await charge(f.limits); const policy = f.tables.get('api_key_cost_limits').get(key);
    policy.weeklyUsd = 4; t.is((await f.limits.refreshAndAdmit(key)).weeklyUsd, 500);
    f.advance(POLICY_TTL_MS); await t.throwsAsync(() => f.limits.refreshAndAdmit(key), { code: 'weekly_cost_limit_exceeded' });
    policy.weeklyUsd = null; f.advance(POLICY_TTL_MS); t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 5_000_000);
    policy.weeklyUsd = 0; f.advance(POLICY_TTL_MS); await t.throwsAsync(() => f.limits.refreshAndAdmit(key), { code: 'weekly_cost_limit_exceeded' });
});
test('warm traffic tolerates Mongo downtime; failed snapshots are retried later', async t => {
    const f = fixture(); await f.limits.refreshAndAdmit(key); f.mongoFail(true);
    await charge(f.limits); await t.throwsAsync(() => f.limits.flush());
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 5_000_000);
    f.mongoFail(false); f.advance(60_000); await f.limits.flush();
    t.is([...f.tables.get('api_key_cost_periods').values()][0].spentMicros, 5_000_000);
});
test('Redis outage retains durable charges and the exhausted allowance after recovery', async t => {
    const f = fixture(); await charge(f.limits, 99_000_000); f.redisFail(true); const before = f.counts().mongo;
    const degraded = await charge(f.limits); t.true(degraded.weeklyCostBudget.degraded);
    await t.throwsAsync(() => f.limits.refreshAndAdmit(key), { code: 'weekly_cost_limit_exceeded' }); t.true(f.counts().mongo > before);
    f.redisFail(false); f.advance(5000); await f.limits.flush();
    await t.throwsAsync(() => f.limits.refreshAndAdmit(key), { code: 'weekly_cost_limit_exceeded' });
    t.is([...f.tables.get('api_key_cost_periods').values()][0].spentMicros, 500_000_000);
});
test('throttled snapshots retry absolute totals without blocking warm admission', async t => {
    const delays = [];
    const f = fixture({ sleep: async delay => { delays.push(delay); t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 5_000_000); } });
    await charge(f.limits);
    f.snapshotErrors([Object.assign(new Error('RetryAfterMs=700'), { code: 16500 })]);
    await f.limits.flush();
    t.is(delays.length, 1); t.true(delays[0] >= 700 && delays[0] < 800);
    t.is([...f.tables.get('api_key_cost_periods').values()][0].spentMicros, 5_000_000);
    t.is(f.limits.dirty.size, 0);
});
test('persistent snapshot throttling is bounded and retains pending totals', async t => {
    const delays = [];
    const f = fixture({ sleep: async delay => { delays.push(delay); } });
    await charge(f.limits);
    f.snapshotErrors(Array.from({ length: 5 }, () => Object.assign(new Error('throttled'), { code: 16500 })));
    await t.throwsAsync(() => f.limits.flush(), { code: 16500 });
    t.is(delays.length, 4); t.is(f.limits.dirty.size, 1);
    f.advance(60_000); await f.limits.flush();
    t.is(f.limits.dirty.size, 0);
    t.is([...f.tables.get('api_key_cost_periods').values()][0].spentMicros, 5_000_000);
});
test('partial snapshot throttling retries only the failed upserts', async t => {
    const f = fixture({ sleep: async () => {} });
    await charge(f.limits);
    await f.limits.record({ weeklyCostBudget: await f.limits.refreshAndAdmit('000000000002') }, { model: 'model', input_tokens: 1_000_000 });
    f.snapshotErrors([Object.assign(new Error('throttled'), { code: 16500, writeErrors: [{ index: 1, code: 16500 }] })]);
    await f.limits.flush();
    t.deepEqual(f.snapshotBatchSizes, [2, 1]);
    t.is(f.limits.dirty.size, 0);
    t.deepEqual([...f.tables.get('api_key_cost_periods').values()].map(row => row.spentMicros), [5_000_000, 5_000_000]);
});
test('Redis loss restores the last Mongo snapshot, without replaying absolute totals', async t => {
    const f = fixture(); await charge(f.limits); await f.limits.flush();
    f.hashes.clear(); f.strings.clear(); const fresh = f.build();
    t.is((await fresh.refreshAndAdmit(key)).spentMicros, 5_000_000);
    await charge(fresh); f.advance(60_000); await fresh.flush();
    t.is([...f.tables.get('api_key_cost_periods').values()][0].spentMicros, 10_000_000);
});
test('ambiguous Redis increment is not retried and does not block generation', async t => {
    const f = fixture(); await f.limits.refreshAndAdmit(key); f.ambiguous(); await charge(f.limits);
    f.advance(5000); t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 5_000_000);
});
test('missing bucket prices and total-only usage are not free', async t => {
    const f = fixture(); const usage = { model: 'model', cache_creation_input_tokens: 1_000_000 };
    await f.limits.record({ weeklyCostBudget: await f.limits.refreshAndAdmit(key) }, usage);
    t.true(usage.cost_pricing_fallback); t.is(usage.estimated_cost_usd, 6.25);
    const legacy = { model: 'model', total_tokens: 1_000_000 };
    await f.limits.record({ weeklyCostBudget: await f.limits.refreshAndAdmit(key) }, legacy);
    t.is(legacy.estimated_cost_usd, 30); t.true(legacy.cost_pricing_fallback);
});
test('operator default allowances accept unlimited and nonnegative amounts', t => {
    for (const value of [undefined, null, '', ' Unlimited ']) t.is(getDefaultWeeklyUsd(value), null);
    t.is(getDefaultWeeklyUsd('0'), 0);
    t.is(getDefaultWeeklyUsd('42.50'), 42.5);
    for (const value of ['-1', 'unknown', 'Infinity']) t.throws(() => getDefaultWeeklyUsd(value));
});

test('a late background read cannot erase a completion charge', async t => {
    const f = fixture();
    await charge(f.limits, 2_000_000);
    const redis = f.limits.redis(), original = redis.hget;
    let release;
    redis.hget = (k, field) => field === 'spentMicros' ? new Promise(resolve => { release = resolve; }) : original(k, field);
    const refreshing = f.limits.sharedBudget(key);
    await new Promise(setImmediate);
    const budget = await f.limits.admit(key);
    await f.limits.record({ weeklyCostBudget: budget }, { request_id: 'late-read', model: 'model', input_tokens: 1_000_000 });
    redis.hget = original; release('10000000'); await refreshing;
    f.advance(5000);
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 15_000_000);
});

test('a fresh instance recovers a durable debit after Redis downtime', async t => {
    const f = fixture(); await charge(f.limits, 2_000_000); await f.limits.flush();
    f.redisFail(true); await charge(f.limits); f.redisFail(false); f.advance(5000);
    const fresh = f.build(); await fresh.flush();
    t.is((await fresh.refreshAndAdmit(key)).spentMicros, 15_000_000);
    t.true([...f.tables.get('api_key_cost_debits').values()].every(event => event.state === 'complete'));
});

test('lost increment reply can be replayed by another worker exactly once', async t => {
    const f = fixture(); await f.limits.refreshAndAdmit(key); f.ambiguous(); await charge(f.limits);
    const fresh = f.build(); await fresh.flush();
    t.is((await fresh.refreshAndAdmit(key)).spentMicros, 5_000_000);
    t.is([...f.hashes.values()][0].requests, '1');
    t.is(f.limits.pendingDebits.size, 1);
    await f.limits.flush(); t.is(f.limits.pendingDebits.size, 0);
});

test('counter eviction before checkpoint replays durable charges even if old receipt keys survive', async t => {
    const f = fixture(); await charge(f.limits, 2_000_000); await f.limits.flush();
    await charge(f.limits); f.hashes.clear(); f.advance(5000);
    const fresh = f.build(); await fresh.flush();
    t.is((await fresh.refreshAndAdmit(key)).spentMicros, 15_000_000);
});

test('crash after checkpoint but before queue acknowledgement does not double charge on restore', async t => {
    const f = fixture(); await charge(f.limits);
    f.limits.debits.complete = async () => { throw new Error('crash before acknowledgement'); };
    await t.throwsAsync(() => f.limits.flush());
    t.is([...f.tables.get('api_key_cost_periods').values()][0].debitCheckpoint.receipts.length, 1);
    f.hashes.clear(); f.strings.clear(); f.advance(5000);
    const fresh = f.build(); await fresh.flush();
    t.is((await fresh.refreshAndAdmit(key)).spentMicros, 5_000_000);
    t.is([...f.hashes.values()][0].requests, '1');
});

test('duplicate completion callbacks across workers and after checkpoint charge once', async t => {
    const f = fixture(); const other = f.build();
    const usage = { request_id: 'same-completion', model: 'model', input_tokens: 1_000_000 };
    const budgets = await Promise.all([f.limits.refreshAndAdmit(key), other.refreshAndAdmit(key)]);
    await Promise.all([f.limits.record({ weeklyCostBudget: budgets[0] }, usage), other.record({ weeklyCostBudget: budgets[1] }, usage)]);
    await f.limits.flush();
    await other.record({ weeklyCostBudget: budgets[1] }, usage);
    t.is((await other.refreshAndAdmit(key)).spentMicros, 5_000_000);
    t.is(f.tables.get('api_key_cost_debits').size, 1);
});

test('pending local charges combine with other workers without compounding on repeated reads', async t => {
    const f = fixture(); await charge(f.limits);
    const original = f.limits.debits.save.bind(f.limits.debits);
    let release; const gate = new Promise(resolve => { release = resolve; });
    f.limits.debits.save = async event => { await gate; return original(event); };
    const writing = f.limits.record({ weeklyCostBudget: await f.limits.refreshAndAdmit(key) }, { request_id: 'pending-local', model: 'model', input_tokens: 1_000_000 });
    await charge(f.build());
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 15_000_000);
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 15_000_000);
    release(); await writing;
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 15_000_000);
});

test('unknown-policy fallback defers period selection and preserves the real unlimited policy', async t => {
    const f = fixture();
    f.tables.set('api_key_cost_limits', new Map([[key, { _id: key, weeklyUsd: null, anchorAt: new Date('2026-09-02T00:00:00Z') }]]));
    f.redisFail(true);
    const budget = await f.limits.refreshAndAdmit(key); t.is(budget.periodId, null);
    await f.limits.record({ weeklyCostBudget: budget }, { request_id: 'cold-policy', model: 'model', input_tokens: 1_000_000 });
    t.is([...f.tables.get('api_key_cost_debits').values()][0].periodId, null);
    f.redisFail(false); f.advance(5000); const fresh = f.build(); await fresh.flush();
    const restored = await fresh.refreshAndAdmit(key);
    t.is(restored.weeklyUsd, null); t.is(restored.start.toISOString(), '2026-09-02T00:00:00.000Z');
    t.is(restored.spentMicros, 5_000_000);
});

test('policy refresh runs ahead of expiry without holding warm admission', async t => {
    const f = fixture(); await f.limits.refreshAndAdmit(key); f.advance(45_000);
    let release; f.blockMongoReads(new Promise(resolve => { release = resolve; }));
    const budget = await f.limits.refreshAndAdmit(key); t.falsy(budget.degraded);
    const refresh = f.limits.loadingPolicies.get(key); t.truthy(refresh);
    f.tables.get('api_key_cost_limits').get(key).weeklyUsd = 0;
    f.blockMongoReads(null); release(); await refresh;
    await t.throwsAsync(() => f.limits.refreshAndAdmit(key), { code: 'weekly_cost_limit_exceeded' });
});


test('the first admission after restore does not add an already checkpointed local pending charge', async t => {
    const f = fixture(); await f.limits.refreshAndAdmit(key); f.ambiguous(); await charge(f.limits);
    await f.build().flush();
    t.is(f.limits.pendingDebits.size, 1);
    f.hashes.clear(); f.strings.clear(); f.advance(5000);
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 5_000_000);
    t.is(f.limits.pendingDebits.size, 0);
});

test('an old worker paused before increment cannot replay a completed debit after Redis reset', async t => {
    const f = fixture(); const budget = await f.limits.refreshAndAdmit(key);
    const redis = f.limits.redis(), evalOriginal = redis.eval;
    let release, paused; const gate = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { paused = resolve; });
    let hold = true;
    redis.eval = async (script, ...args) => {
        if (hold && script.includes('HINCRBY')) { hold = false; paused(); await gate; }
        return evalOriginal(script, ...args);
    };
    const writing = f.limits.record({ weeklyCostBudget: budget }, { request_id: 'stale-generation', model: 'model', input_tokens: 1_000_000 });
    await entered;
    const other = f.build(); await other.flush();
    await charge(other); f.advance(5000); await other.flush(); // prune the first receipt from the checkpoint
    f.hashes.clear(); f.strings.clear();
    t.is((await other.refreshAndAdmit(key)).spentMicros, 10_000_000);
    release(); await writing;
    t.is(f.limits.pendingDebits.size, 0);
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 10_000_000);
});

test('racing snapshots from different Redis generations preserve both sets of debits', async t => {
    const f = fixture(); await charge(f.limits);
    const db = await f.limits.database(), collection = db.collection.bind(db);
    let release, paused; const gate = new Promise(resolve => { release = resolve; });
    const entered = new Promise(resolve => { paused = resolve; });
    let hold = true;
    db.collection = name => {
        const result = collection(name), bulk = result.bulkWrite;
        result.bulkWrite = async (...args) => {
            if (hold) { hold = false; paused(); await gate; }
            return bulk(...args);
        };
        return result;
    };
    const snapshot = f.limits.flushSnapshots(); await entered;
    f.hashes.clear(); f.strings.clear();
    const other = f.build(); await charge(other, 2_000_000);
    await other.flushSnapshots(); // a different one-debit snapshot wins
    release(); await snapshot;
    f.advance(5000); await other.flush();
    t.is((await other.refreshAndAdmit(key)).spentMicros, 15_000_000);
    f.hashes.clear(); f.strings.clear();
    t.is((await f.build().refreshAndAdmit(key)).spentMicros, 15_000_000);
    t.true([...f.tables.get('api_key_cost_debits').values()].every(event => event.state === 'complete'));
});

test('a legacy snapshot ahead of the checkpoint defers recovery without replaying uncertain charges', async t => {
    const f = fixture(); const budget = await f.limits.refreshAndAdmit(key); await charge(f.limits); await f.limits.flush();
    const saved = f.tables.get('api_key_cost_periods').get(budget.periodId);
    saved.requests++; saved.spentMicros += 1_000_000; // old-version snapshot after the last new checkpoint
    f.hashes.clear(); f.strings.clear();
    await t.throwsAsync(() => f.build().sharedBudget(key), { code: 'BUDGET_LEGACY_CHECKPOINT_AHEAD' });
    t.is(saved.spentMicros, 6_000_000);
});

test('receipt backpressure retains overflow debits until a checkpoint makes room', async t => {
    const f = fixture(); const budget = await f.limits.refreshAndAdmit(key);
    for (let i = 0; i < 1002; i++) await f.limits.record({ weeklyCostBudget: budget }, { request_id: `burst-${i}`, model: 'model', input_tokens: 1 });
    t.is(f.limits.pendingDebits.size, 2);
    await f.limits.flush(); f.advance(5000); await f.limits.flush();
    t.is(f.limits.pendingDebits.size, 0);
    t.is((await f.limits.refreshAndAdmit(key)).spentMicros, 5010);
    t.is(f.tables.get('api_key_cost_periods').get(budget.periodId).requests, 1002);
});

test('a Redis persistence restore behind Mongo is rebuilt before acknowledging new charges', async t => {
    const f = fixture(); await charge(f.limits); await f.limits.flush();
    const stale = structuredClone(f.hashes);
    await charge(f.limits); f.advance(5000); await f.limits.flush();
    f.hashes.clear(); for (const [id, row] of stale) f.hashes.set(id, row);
    const fresh = f.build(); await charge(fresh); f.advance(5000); await fresh.flush();
    f.advance(5000); await fresh.flush();
    t.is((await fresh.sharedBudget(key)).spentMicros, 15_000_000);
});

test('a recovered unknown-policy debit is not added again by its original worker', async t => {
    const f = fixture(); f.redisFail(true); await charge(f.limits);
    f.redisFail(false); f.advance(5000); await f.build().flush();
    t.is((await f.limits.sharedBudget(key)).spentMicros, 5_000_000);
    t.is(f.limits.pendingDebits.size, 0);
});

test('background refresh keeps intermittent policies warm and enforces remote cap edits', async t => {
    const f = fixture();
    await charge(f.limits);
    f.advance(POLICY_TTL_MS - 15_000);
    f.tables.get('api_key_cost_limits').get(key).weeklyUsd = 4;
    await f.limits.refreshActivePolicies();
    const before = f.counts();
    await t.throwsAsync(() => f.limits.admit(key), { code: 'weekly_cost_limit_exceeded' });
    t.is(f.counts().mongo, before.mongo, 'admission uses the refreshed policy');
    t.is(f.limits.policies.get(key).weeklyUsd, 4);
    t.is([...f.limits.localSpend.values()][0], 5_000_000, 'refresh never resets spend');
});

test('idle policies stop refreshing after fifteen minutes', async t => {
    const f = fixture();
    await f.limits.admit(key);
    f.advance(15 * 60_000);
    const before = f.counts();
    await f.limits.refreshActivePolicies();
    t.is(f.counts().mongo, before.mongo);
    t.is(f.limits.activePolicies.size, 0);
});

test('background refresh limits concurrency, coalesces batches and survives failures', async t => {
    const f = fixture();
    for (let i = 0; i < 20; i++) f.limits.activePolicies.set(`key-${i}`, +f.limits.now());
    let active = 0, maximum = 0, calls = 0, release;
    const gate = new Promise(resolve => { release = resolve; });
    f.limits.policy = async () => {
        calls++; active++; maximum = Math.max(maximum, active);
        await gate; active--;
        throw new Error('storage unavailable');
    };
    const first = f.limits.refreshActivePolicies();
    const second = f.limits.refreshActivePolicies();
    t.is(calls, 2);
    release();
    await Promise.all([first, second]);
    t.is(maximum, 2); t.is(calls, 16);
    t.falsy(f.limits.policyRefreshBatch);
    await f.limits.close();
    await f.limits.refreshActivePolicies();
    t.is(calls, 16, 'shutdown prevents new refresh work');
});
