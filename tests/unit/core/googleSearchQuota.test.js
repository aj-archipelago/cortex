import test from 'ava';
import { googleQuotaReason, nextGoogleQuotaReset, GoogleQuotaCircuit, searchWithQuotaFailover } from '../../../lib/googleSearchQuota.js';

const dailyError = () => Object.assign(new Error("Quota exceeded for quota metric 'Queries' and limit 'Queries per day' of service 'customsearch.googleapis.com'"), { status: 429 });
const timestamp = value => Date.parse(value);

function fixture() {
    let time = timestamp('2026-10-27T12:00:00Z');
    const entries = new Map();
    const redis = {
        status: 'ready',
        async get(key) {
            const entry = entries.get(key);
            if (!entry || entry.expires <= time) return null;
            return entry.value;
        },
        async set(key, value, px, ttl, nx) {
            if (nx && await this.get(key)) return null;
            entries.set(key, { value, expires: time + Number(ttl) });
            return 'OK';
        },
        async eval(script, count, key, value, retryAt, ttl) {
            const current = await this.get(key);
            if (script.includes('cjson.decode')) {
                if (current && JSON.parse(current).retryAt > Number(retryAt)) return current;
                await this.set(key, value, 'PX', ttl);
                return value;
            }
            if (current === value) { entries.delete(key); return 1; }
            return 0;
        },
    };
    const circuit = () => new GoogleQuotaCircuit({ redis, key: 'test:quota', now: () => time });
    return { redis, circuit, now: () => time, advance: ms => { time += ms; }, setTime: value => { time = timestamp(value); } };
}

test('recognizes Google daily quota, legacy 403 and minute limits, excluding cancellation and unrelated errors', t => {
    t.is(googleQuotaReason(dailyError()), 'daily_quota');
    t.is(googleQuotaReason({ status: 403, responseData: { error: { errors: [{ reason: 'dailyLimitExceeded' }] } } }), 'daily_quota');
    t.is(googleQuotaReason(new Error('DefaultPerDayPerProject')), 'daily_quota');
    t.is(googleQuotaReason(new Error('Queries per minute per user')), 'rate_quota');
    t.is(googleQuotaReason({ status: 429, message: 'RESOURCE_EXHAUSTED' }), 'rate_quota');
    t.is(googleQuotaReason({ status: 400, message: 'Invalid parameter' }), null);
    t.is(googleQuotaReason({ status: 401, message: 'Unauthenticated' }), null);
    t.is(googleQuotaReason(Object.assign(dailyError(), { name: 'AbortError' })), null);
});

test('daily reset follows Pacific midnight through daylight saving changes', t => {
    for (const [now, reset] of [
        ['2026-10-27T12:00:00Z', '2026-10-28T07:00:00Z'],
        ['2026-10-28T06:59:59Z', '2026-10-28T07:00:00Z'],
        ['2026-10-28T07:00:00Z', '2026-10-29T07:00:00Z'],
        ['2026-03-08T07:00:00Z', '2026-03-08T08:00:00Z'],
        ['2026-03-08T10:00:00Z', '2026-03-09T07:00:00Z'],
        ['2026-11-01T06:00:00Z', '2026-11-01T07:00:00Z'],
        ['2026-11-01T10:00:00Z', '2026-11-02T08:00:00Z'],
    ]) t.is(nextGoogleQuotaReset(timestamp(now)), timestamp(reset));
});

test('healthy CSE stays first and never calls Foundry', async t => {
    const f = fixture();
    const expected = '{"items":[]}';
    const result = await searchWithQuotaFailover({ circuit: f.circuit(), google: async () => expected,
        foundry: () => t.fail('Unexpected paid fallback') });
    t.is(result, expected);
});

test('one quota failure opens shared state and all subsequent searches go to Foundry', async t => {
    const f = fixture();
    let googleCalls = 0;
    let foundryCalls = 0;
    const search = circuit => searchWithQuotaFailover({ circuit,
        google: async () => { googleCalls++; throw dailyError(); },
        foundry: async state => { foundryCalls++; t.is(state.reason, 'daily_quota'); return 'fallback'; } });
    t.is(await search(f.circuit()), 'fallback');
    t.is(await search(f.circuit()), 'fallback');
    t.is(googleCalls, 1);
    t.is(foundryCalls, 2);
});

test('only one shared recovery probe runs at reset and success restores CSE', async t => {
    const f = fixture();
    const first = f.circuit();
    await first.fail('daily_quota');
    f.setTime('2026-10-28T07:00:01Z');
    const permit = await first.enter();
    t.true(permit.google);
    t.true(permit.probe);
    const other = f.circuit();
    t.false((await other.enter()).google);
    await first.succeed(permit);
    const recovered = await other.enter();
    t.true(recovered.google);
    t.false(recovered.probe);
});

test('quota still unavailable after reset retries recovery in one minute instead of another day', async t => {
    const f = fixture();
    const circuit = f.circuit();
    await circuit.fail('daily_quota');
    f.setTime('2026-10-28T07:00:01Z');
    const permit = await circuit.enter();
    const state = await circuit.fail('daily_quota', permit);
    t.is(state.retryAt, f.now() + 60_000);
    t.false((await circuit.enter()).google);
    f.advance(60_001);
    t.true((await circuit.enter()).probe);
});

test('minute quota probes again after one minute', async t => {
    const f = fixture();
    const circuit = f.circuit();
    await circuit.fail('rate_quota');
    t.false((await circuit.enter()).google);
    f.advance(60_001);
    t.true((await circuit.enter()).probe);
});

test('late minute failure does not shorten an existing daily circuit', async t => {
    const f = fixture();
    const circuit = f.circuit();
    await circuit.fail('daily_quota');
    const state = await f.circuit().fail('rate_quota');
    t.is(state.reason, 'daily_quota');
    t.is(state.retryAt, timestamp('2026-10-28T07:00:00Z'));
});

test('a minute-quota probe discovering daily exhaustion waits until midnight', async t => {
    const f = fixture();
    const circuit = f.circuit();
    await circuit.fail('rate_quota');
    f.advance(60_001);
    const state = await circuit.fail('daily_quota', await circuit.enter());
    t.is(state.retryAt, timestamp('2026-10-28T07:00:00Z'));
});

test('failed recovery probe keeps serving Foundry on transient CSE failures', async t => {
    const f = fixture();
    const circuit = f.circuit();
    await circuit.fail('daily_quota');
    f.setTime('2026-10-28T07:00:01Z');
    const result = await searchWithQuotaFailover({ circuit,
        google: async () => { throw Object.assign(new Error('Unavailable'), { status: 503 }); },
        foundry: async () => 'fallback' });
    t.is(result, 'fallback');
    t.false((await circuit.enter()).google);
});

test('Redis outage retains local quota protection and permits local recovery', async t => {
    const f = fixture();
    const circuit = f.circuit();
    await circuit.fail('daily_quota');
    f.redis.status = 'reconnecting';
    t.false((await circuit.enter()).google);
    f.setTime('2026-10-28T07:00:01Z');
    const permit = await circuit.enter();
    t.true(permit.probe);
    t.false((await circuit.enter()).google);
    await circuit.succeed(permit);
    t.true((await circuit.enter()).google);
});

test('unrelated errors and cancellation never trigger paid fallback', async t => {
    const f = fixture();
    for (const error of [new Error('Invalid request'), Object.assign(new Error('Cancelled'), { name: 'AbortError' })]) {
        await t.throwsAsync(searchWithQuotaFailover({ circuit: f.circuit(),
            google: async () => { throw error; }, foundry: () => t.fail('Unexpected paid fallback') }), { is: error });
    }
    await t.throwsAsync(searchWithQuotaFailover({ circuit: f.circuit(),
        checkCancelled: () => { throw Object.assign(new Error('Cancelled'), { name: 'AbortError' }); },
        google: () => t.fail('Cancelled Google request'), foundry: () => t.fail('Cancelled Foundry request') }));
});

test('Foundry failure is returned once without retrying CSE or recursing', async t => {
    const f = fixture();
    let calls = 0;
    await t.throwsAsync(searchWithQuotaFailover({ circuit: f.circuit(), google: async () => { throw dailyError(); },
        foundry: async () => { calls++; throw new Error('Foundry unavailable'); } }), { message: 'Foundry unavailable' });
    t.is(calls, 1);
});
