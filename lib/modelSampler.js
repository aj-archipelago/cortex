// Probe eligible models sequentially in the background. Replicas share both
// the per-model attempt window (including failed attempts) and the measured byte time.
import { modelEndpoints, modelProbeRedis, MODEL_SAMPLE_STALENESS_MS } from './requestExecutor.js';
import { modelCatalogCategory } from './modelCatalogCategory.js';
import { modelIsConfigured, PROBE_MAX_AGE_MS } from './modelResponsiveness.js';
import { getModelGroupMembers } from './modelGroups.js';
import { streamPing } from './modelStreamPing.js';
import logger from './logger.js';

const SYNC_INTERVAL_MS = 60_000;
const STARTUP_DELAY_MS = 10_000;
const jitteredDelayMs = (baseMs, random = Math.random) => Math.round(baseMs * (0.8 + random() * 0.4));

function probeTargets(config, models, env = process.env) {
    const groups = config.get('modelGroups') || {};
    const redirects = config.get('modelRedirects') || {};
    // App Service supplies a local endpoint when it assigns a managed identity.
    // Skip impossible probes before reserving their shared Redis attempt windows.
    const appServiceWithoutIdentity = env.WEBSITE_INSTANCE_ID && !env.IDENTITY_ENDPOINT && !env.MSI_ENDPOINT;
    // Redirects in the runtime registry point at the canonical model object.
    const members = new Set(Object.values(groups).flatMap(getModelGroupMembers).map(name => models[name]));
    const eligible = Object.keys(models).filter(name => {
        const model = models[name];
        if (appServiceWithoutIdentity && model.endpoints?.every(endpoint => endpoint.auth?.type === 'azure-entra')) return false;
        const inCatalog = model.metadata?.displayName && modelCatalogCategory(model) === 'chat';
        return !redirects[name] && (inCatalog || members.has(model)) &&
            model.supportsStreaming !== false && modelIsConfigured(model, key => config.get(key));
    });
    // Warm routing choices and the featured picker before the full catalog.
    const priority = name => members.has(models[name]) ? 0 : models[name].metadata?.pickerFeatured ? 1 : 2;
    return eligible.sort((a, b) => priority(a) - priority(b));
}

function recordProbe(model, sample) {
    if (!sample || !Number.isFinite(sample.ttfb) || sample.ttfb <= 0 ||
        !Number.isInteger(sample.sampledAt) || !Number.isInteger(sample.endpoint)) return;
    const age = Date.now() - sample.sampledAt;
    const monitor = model.endpoints[sample.endpoint]?.monitor;
    if (!monitor || age < 0 || age >= PROBE_MAX_AGE_MS) return;
    const previous = monitor.pingTtfbDurations.back();
    if (!previous || sample.sampledAt > previous.recordedAt.getTime()) {
        monitor.recordTTFB(sample.ttfb, 'ping', new Date(sample.sampledAt));
    }
}

async function sampleModels({ config, models, redis, attempts, ping = streamPing }) {
    const names = probeTargets(config, models);
    if (!names.length) return;
    // Respect shared limits even while a configured Redis connection is reconnecting.
    if (config.get('storageConnectionString') && redis?.status !== 'ready') return;
    const scope = [config.get('cortexId'), process.env.WEBSITE_SITE_NAME, process.env.WEBSITE_SLOT_NAME];
    const prefix = `cortex:probes:v1:{${scope.map(item => encodeURIComponent(item || '')).join(':')}}:`;
    const sampleKeys = names.map(name => prefix + 'sample:' + name);
    const shared = redis ? await redis.mget(...sampleKeys) : [];
    for (const [index, name] of names.entries()) {
        const model = models[name];
        if (shared[index]) {
            try { recordProbe(model, JSON.parse(shared[index])); }
            catch (error) { logger.debug(`Invalid cached model probe for ${name}: ${error.message}`); }
        }

        const now = Date.now();
        if (now - (attempts.get(name) || 0) < MODEL_SAMPLE_STALENESS_MS) continue;
        if (model.endpoints.some(ep => ep.monitor.getSampleAge('ping') < MODEL_SAMPLE_STALENESS_MS)) continue;
        if (redis && !await redis.set(prefix + 'attempt:' + name, '1', 'PX', MODEL_SAMPLE_STALENESS_MS, 'NX')) continue;
        attempts.set(name, now);
        try {
            const sample = await ping(name);
            if (!sample) continue;
            recordProbe(model, sample);
            if (redis) await redis.set(sampleKeys[index], JSON.stringify(sample), 'PX', PROBE_MAX_AGE_MS);
        } catch (error) {
            logger.debug(`Model probe failed for ${name}: ${error.message}`);
        }
    }
}

let timerHandle = null;
function startModelSampler(config) {
    if (timerHandle) return;
    const attempts = new Map();
    function schedule(delay) {
        const timer = setTimeout(async () => {
            try {
                await sampleModels({ config, models: modelEndpoints, redis: modelProbeRedis, attempts });
            } catch (error) {
                logger.warn(`Could not sync model probes: ${error.message}`);
            } finally {
                if (timerHandle === timer) schedule(jitteredDelayMs(SYNC_INTERVAL_MS));
            }
        }, delay);
        timer.unref?.();
        timerHandle = timer;
    }
    schedule(jitteredDelayMs(STARTUP_DELAY_MS));
}

function stopModelSampler() {
    clearTimeout(timerHandle);
    timerHandle = null;
}

export { startModelSampler, stopModelSampler, jitteredDelayMs, probeTargets, sampleModels };
