import test from 'ava';
import CortexRequest from '../../../lib/cortexRequest.js';
import { buildLimiterScheduleOptions, runWithLimiter } from '../../../lib/requestExecutor.js';
import RequestMonitor from '../../../lib/requestMonitor.js';
import { modelResponsiveness } from '../../../lib/modelResponsiveness.js';
import { probeTargets, sampleModels, jitteredDelayMs } from '../../../lib/modelSampler.js';
import { withTimeout } from '../../../lib/modelStreamPing.js';

test('sampler requests bypass endpoint limiter scheduling', async (t) => {
    let scheduleCalled = false;
    const cortexRequest = new CortexRequest({ bypassLimiter: true });
    const endpoint = {
        limiter: {
            schedule() {
                scheduleCalled = true;
                throw new Error('limiter should not be used');
            },
        },
    };

    const result = await runWithLimiter(cortexRequest, endpoint, {}, async () => 'sampled');

    t.is(result, 'sampled');
    t.false(scheduleCalled);
});

test('normal requests still schedule through endpoint limiter', async (t) => {
    let scheduleCalled = false;
    let scheduleOptions;
    const cortexRequest = new CortexRequest();
    const endpoint = {
        limiter: {
            schedule(options, task) {
                scheduleCalled = true;
                scheduleOptions = options;
                return task();
            },
        },
    };

    const result = await runWithLimiter(cortexRequest, endpoint, { id: 'request-1' }, async () => 'limited');

    t.is(result, 'limited');
    t.true(scheduleCalled);
    t.is(scheduleOptions.id, 'request-1');
    t.is(scheduleOptions.expiration, 11 * 60 * 1000);
});

test('limiter schedule options preserve explicit expiration', (t) => {
    const options = buildLimiterScheduleOptions('request-2', { expiration: 1234 });

    t.deepEqual(options, { id: 'request-2', expiration: 1234 });
});

test('sampler execute timeout rejects bounded hangs', async (t) => {
    const error = await t.throwsAsync(
        withTimeout(new Promise(() => {}), 5, 'sampler timed out'),
    );

    t.is(error.message, 'sampler timed out');
});

test('sampler interval jitter spreads timer by twenty percent either way', (t) => {
    t.is(jitteredDelayMs(1000, () => 0), 800);
    t.is(jitteredDelayMs(1000, () => 0.5), 1000);
    t.is(jitteredDelayMs(1000, () => 1), 1200);
});

const chat = (metadata = {}) => ({
    metadata: { displayName: 'Chat', category: 'chat', ...metadata },
    endpoints: [{ monitor: new RequestMonitor() }],
});
const configFor = values => ({ get: key => values[key] });

test('probes group members, featured models and the full selectable streaming chat catalog once', t => {
    const grouped = chat({ displayName: undefined });
    const models = {
        older: chat(), neon: chat({ pickerFeatured: true }), grouped, alias: grouped,
        media: chat({ category: 'video' }), unavailable: chat({ isAvailable: false }),
        missingAuth: chat({ requiredEnv: 'GCP_SERVICE_ACCOUNT_KEY' }),
        batch: { ...chat(), supportsStreaming: false },
        unnamed: chat({ displayName: undefined }), noEndpoints: { ...chat(), endpoints: [] },
        inferredMedia: { ...chat({ category: undefined }), type: 'REPLICATE' },
    };
    const config = configFor({ modelGroups: { group: { members: ['alias', 'neon'] } }, modelRedirects: { alias: 'grouped' } });
    const targets = probeTargets(config, models);
    t.deepEqual(targets.sort(), ['grouped', 'neon', 'older']);
    t.deepEqual(probeTargets(configFor({}), { older: models.older }), ['older']);
});

test('an App Service without managed identity skips Entra-only probes', t => {
    const entra = { auth: { type: 'azure-entra' } };
    const models = {
        entraOnly: { ...chat(), endpoints: [entra, entra] },
        keyOnly: chat(),
        mixed: { ...chat(), endpoints: [entra, ...chat().endpoints] },
    };
    const config = configFor({});
    const appService = { WEBSITE_INSTANCE_ID: 'test-instance' };
    t.deepEqual(probeTargets(config, models, appService).sort(), ['keyOnly', 'mixed']);
    for (const env of [{}, { ...appService, IDENTITY_ENDPOINT: 'fixture' }, { ...appService, MSI_ENDPOINT: 'fixture' }]) {
        t.deepEqual(probeTargets(config, models, env).sort(), ['entraOnly', 'keyOnly', 'mixed']);
    }
});

test('replicas share one attempt and import its original measurement without extending freshness', async t => {
    const config = configFor({ storageConnectionString: 'fixture', cortexId: 'test' });
    const store = new Map();
    const redis = {
        status: 'ready',
        mget: async (...keys) => keys.map(key => store.get(key)),
        async set(key, value, px, ttl, nx) {
            t.is(px, 'PX');
            t.true(ttl > 0);
            if (nx && store.has(key)) return null;
            store.set(key, value);
            return 'OK';
        },
    };
    const sampledAt = Date.now() - 1000;
    let calls = 0;
    const worker = () => ({
        config, redis, attempts: new Map(), models: { neon: chat(), fails: chat() },
        ping: async name => {
            calls++;
            if (name === 'neon') return { sampledAt, endpoint: 0, ttfb: 2100 };
        },
    });
    const workers = [worker(), worker()];
    await Promise.all(workers.map(sampleModels));
    for (const w of workers) {
        await sampleModels(w);
        await sampleModels(w);
        const reading = modelResponsiveness(w.models.neon);
        t.is(reading.status, 'moderate');
        t.is(reading.sampledAt, sampledAt);
        t.is(reading.sampleCount, 1);
        t.is(modelResponsiveness(w.models.fails).status, 'unknown');
    }
    t.is(calls, 2);
});

test('without Redis failed probes cool down locally, and a disconnected replica waits', async t => {
    let calls = 0;
    const state = { models: { model: chat() }, attempts: new Map(), ping: async () => { calls++; } };
    await sampleModels({ ...state, config: configFor({ storageConnectionString: 'fixture' }) });
    t.is(calls, 0);
    await sampleModels({ ...state, config: configFor({}) });
    await sampleModels({ ...state, config: configFor({}) });
    t.is(calls, 1);
});
