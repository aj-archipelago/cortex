import test from 'ava';
import { RedisSearchCache, searchCacheKey, searchCachePolicy, searchCacheTelemetry } from '../../../lib/searchCache.js';

const request = { provider: 'google_cse', url: 'https://example.com/search',
    params: { q: '"Gaza ceasefire"', cx: 'engine-1', num: 10, lr: 'lang_en', key: 'secret' } };
const response = (headers = {}) => ({ status: 200, data: { items: [{ link: 'https://example.org' }] }, headers });
const policy = (headers, extra = {}) => searchCachePolicy({ provider: 'google_cse', response: response(headers), ttlMs: 300_000, ...extra });

test('global identity ignores credentials and object order, but preserves all search semantics', t => {
    const key = searchCacheKey(request);
    t.false(key.includes('secret'));
    t.false(key.includes('Gaza'));
    t.is(key, searchCacheKey({ ...request, params: { key: 'rotated', lr: 'lang_en', num: 10, cx: 'engine-1', q: '"Gaza ceasefire"' } }));
    for (const change of [{ lr: 'lang_ar' }, { num: 5 }, { start: 11 }, { cx: 'engine-2' },
        { q: 'Gaza ceasefire' }, { dateRestrict: 'd1' }, { gl: 'qa' }, { siteSearch: 'example.com' }]) {
        t.not(key, searchCacheKey({ ...request, params: { ...request.params, ...change } }));
    }
    t.not(key, searchCacheKey({ ...request, provider: 'brave' }));
    t.not(key, searchCacheKey(request, 'development'));
    t.not(key, searchCacheKey({ ...request, headers: { 'X-Origin': 'different' } }));
});

test('Google uses the configured TTL without freshness headers; explicit restrictions win', t => {
    t.is(policy({}).ttlMs, 300_000);
    t.is(policy({ Vary: 'X-Origin' }).ttlMs, 300_000);
    t.is(policy({}, { ttlMs: 60_000 }).ttlMs, 60_000);
    for (const value of ['private, max-age=60', 'no-store, max-age=60', 'no-cache', 'max-age=0']) {
        t.is(policy({ 'cache-control': value }).ttlMs, 0);
    }
    t.is(policy({ 'Cache-Control': 'public, max-age=60', Age: '12' }).ttlMs, 48_000);
    t.is(policy({ 'cache-control': 'max-age=3600, s-maxage="30"' }).ttlMs, 30_000);
    t.is(policy({ 'cache-control': 'max-age=broken' }).ttlMs, 0);
    t.is(policy({ 'cache-control': 'max-age=60', vary: '*' }).ttlMs, 0);
    t.is(policy({ 'cache-control': 'max-age=60', vary: 'Authorization' }).ttlMs, 0);
    t.is(policy({ 'cache-control': 'max-age=60', 'set-cookie': 'private' }).ttlMs, 0);
});

test('expiry accounts for origin age and never extends the configured lifetime', t => {
    const now = Date.parse('2026-09-22T06:00:00Z');
    t.is(policy({ date: 'Tue, 22 Sep 2026 05:59:20 GMT', 'cache-control': 'max-age=60' }, { now }).ttlMs, 20_000);
    t.is(policy({ date: 'Tue, 22 Sep 2026 05:59:20 GMT', expires: 'Tue, 22 Sep 2026 06:00:30 GMT' }, { now }).ttlMs, 30_000);
    t.is(policy({ 'cache-control': 'max-age=86400' }).ttlMs, 300_000);
    t.is(policy({ 'cache-control': 'max-age=86400' }).providerTtlMs, 86400000);
    t.is(policy({}).providerTtlMs, null);
    t.is(policy({ 'cache-control': 'no-store' }).providerTtlMs, 0);
});

test('Brave storage permission is explicit and errors are never stored', t => {
    t.is(policy({}, { provider: 'brave' }).reason, 'storage_rights_required');
    t.is(policy({}, { provider: 'brave', braveStorageAllowed: true }).ttlMs, 300_000);
    for (const data of [{ error: 'quota' }, [{ error: 'failure' }], null]) {
        t.is(policy({}, { provider: 'brave', braveStorageAllowed: true, response: { status: 200, data } }).ttlMs, 0);
    }
    t.is(policy({}, { response: { status: 429, data: {} } }).ttlMs, 0);
});

test('Redis outages have a bounded cost and do not retry the provider load', async t => {
    let calls = 0;
    const redis = { get: () => new Promise(() => {}), eval: () => Promise.resolve(0) };
    const cache = new RedisSearchCache({ redis, operationTimeoutMs: 20 });
    const started = Date.now();
    const result = await cache.run(request, async () => { calls++; return response(); });
    t.is(calls, 1);
    t.is(result.searchCache.reason, 'redis_unavailable');
    t.true(Date.now() - started < 500);
    await t.throwsAsync(cache.run(request, async () => { calls++; throw new Error('provider failed'); }), { message: 'provider failed' });
    t.is(calls, 2);
});

test('private requests and missing Brave storage permission bypass Redis entirely', async t => {
    const cache = new RedisSearchCache({ redis: { get: () => { throw new Error('must not read'); } } });
    t.is((await cache.run({ ...request, headers: { Cookie: 'session=private' } }, async () => response())).searchCache.reason, 'private_request');
    t.is((await cache.run({ ...request, provider: 'brave' }, async () => response())).searchCache.reason, 'storage_rights_required');
});

test('telemetry uses keyed fingerprints and only coarse request metadata', t => {
    const metadata = searchCacheTelemetry(request, 'prod', 'telemetry-secret');
    t.regex(metadata.queryFingerprint, /^[a-f0-9]{64}$/);
    t.is(metadata.queryFingerprint, metadata.keyFingerprint);
    t.is(metadata.keyFingerprint, searchCacheTelemetry({ ...request, params: { ...request.params, key: 'rotated' } }, 'prod', 'telemetry-secret').keyFingerprint);
    t.not(metadata.keyFingerprint, searchCacheTelemetry(request, 'dev', 'telemetry-secret').keyFingerprint);
    t.not(metadata.keyFingerprint, searchCacheTelemetry(request, 'prod', 'other-secret').keyFingerprint);
    t.not(metadata.keyFingerprint, searchCacheTelemetry({ ...request, params: { ...request.params, lr: 'lang_ar' } }, 'prod', 'telemetry-secret').keyFingerprint);
    for (const forbidden of ['Gaza', 'engine-1', 'example.com', 'secret', 'lang_en']) t.false(JSON.stringify(metadata).includes(forbidden));
    t.is(searchCacheTelemetry(request, 'prod').queryFingerprint, undefined);
    const logicalParams = { text: 'private query', count: 3, freshness: 'd1', constraints: { siteSearch: 'private.example' } };
    const first = searchCacheTelemetry({ ...request, provider: 'foundry', logicalParams, params: { revision: 'v1', query: logicalParams } }, 'prod', 'secret');
    const next = searchCacheTelemetry({ ...request, provider: 'foundry', logicalParams, params: { revision: 'v2', query: logicalParams } }, 'prod', 'secret');
    t.is(first.queryFingerprint, next.queryFingerprint);
    t.not(first.keyFingerprint, next.keyFingerprint);
    t.is(first.freshnessClass, 'restricted');
    t.is(first.filterCount, 1);
    t.is(first.resultLimit, 3);
});

test('bypasses, failed loads and cancellation each emit one terminal event without exposing errors', async t => {
    const events = [];
    let now = 1000, calls = 0;
    const cache = new RedisSearchCache({ now: () => now, onEvent: event => events.push(event), fingerprintKey: 'secret' });
    await cache.run(request, async () => { calls++; now += 20; return response(); });
    t.is(events.length, 1);
    t.like(events[0], { outcome: 'bypass', reason: 'redis_unconfigured', providerCalled: true, providerMs: 20, elapsedMs: 20,
        resultCount: 1, requestedMaxAgeMs: null, maxAgeMs: 300000, ttlMs: 0, schemaVersion: 2 });
    const failure = new Error('query and credential must not appear in telemetry');
    await t.throwsAsync(cache.run(request, async () => { calls++; throw failure; }), { is: failure });
    t.is(events.length, 2);
    t.like(events[1], { outcome: 'error', reason: 'provider_load_failed', providerCalled: true });
    await t.throwsAsync(cache.run(request, async () => { calls++; return response(); }, { isCancelled: () => true }), { name: 'AbortError' });
    t.is(events.length, 3);
    t.like(events[2], { outcome: 'cancelled', providerCalled: false });
    t.is(calls, 2);
    t.false(JSON.stringify(events).includes(failure.message));
});
