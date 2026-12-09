import test from 'ava';
import { modelResponsiveness, fastestGroupMember, PROBE_MAX_AGE_MS } from '../../../lib/modelResponsiveness.js';

const now = 1800000000000;
const model = (ms, age = 1000, healthy = true) => ({ endpoints: [{
    url: 'https://secret.example', headers: { Authorization: 'secret' },
    monitor: { healthy, pingTtfbDurations: { toArray: () => [{ ttfb: ms, recordedAt: new Date(now - age) }] } },
}] });

test('Automatic picks the fastest recent peer even inside the legacy twenty percent band', t => {
    const endpoints = { sol: model(700), astra: model(600), argon: model(1000) };
    t.is(fastestGroupMember(['sol', 'astra', 'argon'], endpoints, () => undefined, now), 'astra');
});
test('unknown, stale, unhealthy and unavailable readings cannot win the speed comparison', t => {
    const endpoints = { unknown: model(0), stale: model(1, PROBE_MAX_AGE_MS + 1), unhealthy: model(1, 100, false), gated: { ...model(1), metadata: { isAvailable: false } }, good: model(1500) };
    t.is(fastestGroupMember(Object.keys(endpoints), endpoints, () => undefined, now), 'good');
    t.deepEqual(modelResponsiveness(endpoints.stale, now), { status: 'unknown' });
});
test('without measurements Automatic stays inside its configured group', t => {
    t.is(fastestGroupMember(['missing', 'fallback', 'later'], { fallback: model(0), later: model(0) }, () => undefined, now), 'fallback');
});
test('probe summaries contain only response timing and freshness, never endpoint data', t => {
    t.deepEqual(modelResponsiveness(model(1600), now), { status: 'quick', timeToFirstByteMs: 1600, sampledAt: now - 1000, expiresAt: now - 1000 + PROBE_MAX_AGE_MS, sampleCount: 1 });
});
