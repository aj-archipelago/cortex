import Redis from 'ioredis';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../config.js';
import { SearchPolicy, searchPrincipal, takeRunSearchSlot } from './searchPolicy.js';
import { requestState } from '../server/requestState.js';
import logger from './logger.js';

export function admissionNamespace() {
    const database = (process.env.MONGO_URI || config.get('cortexId') || 'local')
        .replace(/\/\/[^/]*@/, '//').split('?')[0];
    return `cortex:${createHash('sha256').update(database).digest('hex').slice(0, 24)}`;
}

let redis;
let policy;
const admissionContext = new AsyncLocalStorage();
export const withSearchAdmission = (admission, run) => admissionContext.run(admission, run);
export function getSearchRedis() {
    if (!redis && config.get('storageConnectionString')) {
        redis = new Redis(config.get('storageConnectionString'), {
            enableOfflineQueue: false, maxRetriesPerRequest: 0, connectTimeout: 1000,
            commandTimeout: 250, retryStrategy: times => Math.min(times * 500, 5000),
        });
        redis.on('error', () => {});
    }
    return redis;
}

export function getSearchPolicy() {
    if (!policy) policy = new SearchPolicy({ redis: getSearchRedis(),
        // Scope by database, so dev cannot spend production users' allowances.
        namespace: `${admissionNamespace()}:search-policy:v1`,
        cseLimit: config.get('searchCsePerWindow'), hardLimit: config.get('searchMaxPerWindow'),
        windowMs: config.get('searchWindowSeconds') * 1000,
    });
    return policy;
}

export async function admitSearch(request) {
    if (admissionContext.getStore()) return admissionContext.getStore();
    const rootRequestId = request.pathwayResolver?.rootRequestId || request.requestId;
    const state = requestState[rootRequestId] ||= {};
    takeRunSearchSlot(state, config.get('searchMaxPerRun'));
    const admission = await getSearchPolicy().admit(searchPrincipal(request.pathwayResolver));
    logger.info(JSON.stringify({ event: 'search_admission', requestId: request.requestId,
        rootRequestId, userKey: admission.userKey, provider: admission.provider, count: admission.count }));
    return admission;
}

// Start connecting during server initialization, before the first search.
getSearchRedis();
