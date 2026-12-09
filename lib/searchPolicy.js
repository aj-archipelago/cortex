import { createHash } from 'node:crypto';

// One command per search. Fixed window starts with the user's first request;
// rejected traffic never extends it. Redis time prevents replica clock drift.
const ADMIT = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
local ttl = redis.call('PTTL', KEYS[1])
if count >= tonumber(ARGV[2]) and ttl > 0 then return {0, count, ttl} end
count = redis.call('INCR', KEYS[1])
if count == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1])
end
return {1, count, ttl}
`;

export function searchLimitError(message, code, retryAfterSeconds, status = 429) {
    return Object.assign(new Error(message), { status, code, retryAfterSeconds });
}

export class SearchPolicy {
    constructor({ redis, namespace = 'cortex:search-policy:v1', cseLimit = 100,
        hardLimit = 1000, windowMs = 3_600_000, now = Date.now }) {
        if (!Number.isInteger(cseLimit) || cseLimit < 0 || !Number.isInteger(hardLimit)
            || hardLimit < Math.max(cseLimit, 1) || !Number.isInteger(windowMs) || windowMs < 1000) {
            throw new Error('Invalid search policy limits');
        }
        Object.assign(this, { redis, namespace, cseLimit, hardLimit, windowMs, now });
    }

    async admit(principal) {
        const userKey = createHash('sha256').update(principal).digest('hex');
        let result;
        try {
            // Never replace shared paid-work limits with unlimited local traffic.
            if (!this.redis || this.redis.status !== 'ready') throw new Error('unavailable');
            result = await this.redis.eval(ADMIT, 1, `${this.namespace}:${userKey}`, this.windowMs, this.hardLimit);
        } catch {
            throw searchLimitError('Search is temporarily unavailable. Please retry in a few seconds.',
                'SEARCH_ADMISSION_UNAVAILABLE', 5, 503);
        }
        const [allowed, count, ttl] = result.map(Number);
        const retryAfterSeconds = Math.max(1, Math.ceil(ttl / 1000));
        if (!allowed) throw searchLimitError(`Search request limit reached. Try again in ${retryAfterSeconds} seconds.`,
            'SEARCH_LIMITED', retryAfterSeconds);
        return { provider: count <= this.cseLimit ? 'google_cse' : 'foundry',
            retryAt: this.now() + ttl, userKey, count };
    }
}

// Only signed identity is trusted. Legacy service callers share one bucket;
// changing entityId, contextId, or model-written arguments cannot mint quotas.
export function searchPrincipal(resolver) {
    return resolver?.storageGrant?.claims?.sub
        ? `user:${resolver.storageGrant.claims.sub}` : 'service:unsigned';
}

export function takeRunSearchSlot(state, max = 30) {
    if ((state.searchRequests || 0) >= max) {
        throw searchLimitError('This agent run has reached its search limit. Finish using the sources already retrieved.',
            'SEARCH_RUN_LIMITED', 0);
    }
    state.searchRequests = (state.searchRequests || 0) + 1;
}
