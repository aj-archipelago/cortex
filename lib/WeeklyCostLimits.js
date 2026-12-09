import { MongoClient } from 'mongodb';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Redis from 'ioredis';
import { WeeklyCostDebitStore } from './WeeklyCostDebitStore.js';

export const POLICY_TTL_MS = 60_000;
export const SNAPSHOT_INTERVAL_MS = 60_000;
export const BUDGET_REFRESH_INTERVAL_MS = 5000;
export const RECOVERY_INTERVAL_MS = 5000;
const POLICY_REFRESH_AHEAD_MS = 20_000;
const POLICY_KEEP_WARM_MS = 15 * 60_000;
const MAX_CHECKPOINT_RECEIPTS = 1000;
const MAX_TRACKED_KEYS = 10_000;
const MAX_BUDGET_REFRESHES = 4;
const RETENTION_MS = 90 * 86_400_000;

// Keys are scoped to the database, so shared Redis cannot mix environments.
export function budgetRedisPrefix(uri) {
    const url = new URL(uri);
    return `cortex:weekly-cost:v2:${createHash('sha256').update(url.host + url.pathname).digest('hex').slice(0, 16)}:`;
}

const SEED_COUNTER = `
if redis.call('EXISTS', KEYS[1]) == 0 then
    redis.call('HSET', KEYS[1], 'spentMicros', ARGV[1], 'requests', ARGV[2], 'fallbackRequests', ARGV[3])
    redis.call('PEXPIREAT', KEYS[1], ARGV[4])
end
if not redis.call('HGET', KEYS[1], 'generation') then
    redis.call('HSET', KEYS[1], 'generation', ARGV[5], 'baseRevision', ARGV[6])
    for i = 2, #KEYS do
        local id = ARGV[i + 5]
        redis.call('SET', KEYS[i], ARGV[5], 'PXAT', ARGV[4])
        redis.call('HSET', KEYS[1], 'pending:' .. id, '1')
    end
    redis.call('HSET', KEYS[1], 'pendingDebits', #KEYS - 1)
end
return redis.call('HGET', KEYS[1], 'spentMicros')
`;

const ADD_COST = `
if redis.call('HGET', KEYS[1], 'generation') ~= ARGV[4] then return {0, 0} end
if redis.call('GET', KEYS[2]) == ARGV[4] then
    return {1, tonumber(redis.call('HGET', KEYS[1], 'spentMicros'))}
end
if tonumber(redis.call('HGET', KEYS[1], 'pendingDebits') or '0') >= tonumber(ARGV[6]) then return {2, 0} end
local spent = redis.call('HINCRBY', KEYS[1], 'spentMicros', ARGV[1])
redis.call('HINCRBY', KEYS[1], 'requests', 1)
redis.call('HINCRBY', KEYS[1], 'fallbackRequests', ARGV[2])
redis.call('HSET', KEYS[1], 'pending:' .. ARGV[3], '1')
redis.call('HINCRBY', KEYS[1], 'pendingDebits', 1)
redis.call('SET', KEYS[2], ARGV[4], 'PXAT', ARGV[5])
return {1, spent}
`;

const READ_WITH_PENDING = `
local spent = redis.call('HGET', KEYS[1], 'spentMicros')
if not spent then return false end
local generation = redis.call('HGET', KEYS[1], 'generation')
local total = tonumber(spent)
local result = {spent, 0}
for i = 2, #KEYS do
    local included = generation and redis.call('GET', KEYS[i]) == generation
    if not included then total = total + tonumber(ARGV[i - 1]) end
    result[i + 1] = included and 1 or 0
end
result[2] = tostring(total)
return result
`;

const RELEASE_RECEIPTS = `
if redis.call('HGET', KEYS[1], 'generation') ~= ARGV[1] then return 0 end
local removed = 0
for i = 2, #ARGV do removed = removed + redis.call('HDEL', KEYS[1], 'pending:' .. ARGV[i]) end
if removed > 0 then redis.call('HINCRBY', KEYS[1], 'pendingDebits', -removed) end
return removed
`;

const INVALIDATE_COUNTER = `
if redis.call('HGET', KEYS[1], 'generation') == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

const ADVANCE_CHECKPOINT = `
if redis.call('HGET', KEYS[1], 'generation') ~= ARGV[1] then return 0 end
local revision = redis.call('HGET', KEYS[1], 'baseRevision')
if revision == ARGV[3] then return 1 end
if revision ~= ARGV[2] then return 0 end
for i = 4, #ARGV do
    if redis.call('HEXISTS', KEYS[1], 'pending:' .. ARGV[i]) == 0 then return 0 end
end
redis.call('HSET', KEYS[1], 'baseRevision', ARGV[3])
return 1
`;

export const DEFAULT_WEEKLY_USD = null;
export function getDefaultWeeklyUsd(value = process.env.CORTEX_DEFAULT_WEEKLY_COST_USD) {
    if (value == null || String(value).trim() === '' || String(value).trim().toLowerCase() === 'unlimited') return DEFAULT_WEEKLY_USD;
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) throw new Error('CORTEX_DEFAULT_WEEKLY_COST_USD must be a nonnegative number or unlimited');
    return amount;
}
export const WEEK_MS = 7 * 86_400_000;
export const LIMITS_COLLECTION = 'api_key_cost_limits';
export const USAGE_COLLECTION = 'api_key_cost_periods';

export function budgetPeriod(anchor, now = new Date()) {
    const start = new Date(+new Date(anchor) + Math.max(0, Math.floor((+now - +new Date(anchor)) / WEEK_MS)) * WEEK_MS);
    return { start, end: new Date(+start + WEEK_MS) };
}

export function modelPricing(modelName, models, usage = {}, at = new Date()) {
    const rates = { input: 5, output: 30, cacheWrite: 6.25, cacheRead: 0.5 };
    const promptTokens = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
        .reduce((total, field) => total + Math.max(0, Number(usage[field]) || 0), 0);
    let match, snapshotMatch;
    // Providers may return a dated OpenAI model name while the catalog lists
    // its base name. Exact configured prices always win over this alias.
    const baseModel = typeof modelName === 'string'
        ? modelName.match(/^(gpt-[a-z\d.-]+|o\d[a-z\d.-]*)-\d{4}-\d{2}-\d{2}$/i)?.[1] : null;
    for (const [id, model] of Object.entries(models || {})) {
        const base = model.metadata?.pricing;
        if (!base) continue;
        const pricing = promptTokens >= base.longContext?.minInputTokens ? { ...base, ...base.longContext } : base;
        for (const field of Object.keys(rates)) rates[field] = Math.max(rates[field], Number(pricing[field]) || 0);
        const aliases = [id, ...(model.restChatAliases || []), model.emulateOpenAIChatModel, model.emulateOpenAICompletionModel, model.params?.model, ...(model.endpoints || []).map(endpoint => endpoint.params?.model)];
        if (aliases.includes(modelName)) match = pricing;
        if (baseModel && aliases.includes(baseModel)) snapshotMatch = pricing;
    }
    match ||= snapshotMatch;
    const missingRates = Object.keys(rates).filter(field => !Number.isFinite(match?.[field]) || match[field] < 0);
    for (const field of Object.keys(rates)) if (!missingRates.includes(field)) rates[field] = match[field];
    let fallback = !match;
    const change = match?.cacheWriteChange;
    if (change && +new Date(at) >= Date.parse(change.effectiveDate)) {
        rates.cacheWrite = change.rate;
        if (usage.input_tokens > 0 && usage.cache_creation_input_tokens == null) {
            // The input charge is known. Debit the premium only for reported writes.
            fallback = true;
        }
    }
    return { rates, fallback, missingRates };
}

export function estimateCostMicros(usage, pricing) {
    const fields = { input_tokens: 'input', output_tokens: 'output', cache_creation_input_tokens: 'cacheWrite', cache_read_input_tokens: 'cacheRead' };
    return Math.ceil(Object.entries(fields).reduce((sum, [field, rate]) => sum + Math.max(0, Number(usage[field]) || 0) * Math.max(0, Number(pricing[rate]) || 0), 0));
}

export class WeeklyCostLimits {
    constructor({
        defaultWeeklyUsd = getDefaultWeeklyUsd(),
        getUri = () => process.env.MONGO_URI,
        getRedisUri = () => process.env.COST_LIMIT_REDIS_URL || process.env.STORAGE_CONNECTION_STRING,
        getModels = () => ({}),
        createClient = uri => new MongoClient(uri, { maxPoolSize: 2, serverSelectionTimeoutMS: 2000, waitQueueTimeoutMS: 2000, timeoutMS: 2000 }),
        createRedis = uri => new Redis(uri, {
            commandTimeout: 500, connectTimeout: 1000, maxRetriesPerRequest: 0, lazyConnect: true,
            enableOfflineQueue: false, autoResendUnfulfilledCommands: false,
            retryStrategy: attempt => Math.min(attempt * 250, 5000),
        }),
        now = () => new Date(), onError = () => {}, onEvent = () => {}, autoFlush = true,
        sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
        journalDirectory,
    } = {}) {
        Object.assign(this, { defaultWeeklyUsd, getUri, getRedisUri, getModels, createClient, createRedis, now, onError, onEvent, autoFlush, sleep });
        this.connection = null;
        this.policies = new Map();
        this.loadingPolicies = new Map();
        this.activePolicies = new Map();
        this.seeding = new Map();
        this.localSpend = new Map();
        this.dirty = new Map();
        this.retryAt = 0;
        this.lastWarning = -Infinity;
        this.activeBudgets = new Map();
        this.budgetRefreshQueue = new Set();
        this.budgetRefreshJobs = new Set();
        this.pendingDebits = new Map();
        this.applyingDebits = new Map();
        this.debits = new WeeklyCostDebitStore({ database: () => this.database(), now,
            directory: journalDirectory || (() => process.env.COST_LIMIT_OUTBOX_DIR || (process.env.WEBSITE_INSTANCE_ID
                ? join('/home/data/cortex-budget-outbox', createHash('sha256').update(this.prefix()).digest('hex').slice(0, 16)) : null)),
        });
        if (autoFlush && this.getUri()) {
            this.timer = setInterval(() => {
                this.refreshActiveBudgets();
                this.refreshActivePolicies().catch(error => this.degraded(error, { backoff: false }));
                this.flush({ background: true }).catch(error => this.degraded(error));
            }, RECOVERY_INTERVAL_MS);
            this.timer.unref();
        }
    }

    prefix() { return process.env.COST_LIMIT_REDIS_PREFIX || budgetRedisPrefix(this.getUri()); }
    counterKey(periodId) { return `${this.prefix()}period:${periodId}`; }
    receiptKey(periodId, id) {
        const counter = this.counterKey(periodId);
        // The existing counter has no hash tag by default. A tag containing its
        // full key puts receipts in the same Redis Cluster slot, without moving it.
        const tag = /\{([^}]+)\}/.exec(counter)?.[1] || counter;
        return `${counter}:{${tag}}:debit:${id}`;
    }

    localAllowance(periodId, apiKeyId) {
        return (this.localSpend.get(periodId) || 0) + [...this.pendingDebits.values()]
            .filter(event => (event.periodId === periodId || event.periodId === null) && event.apiKeyId === apiKeyId)
            .reduce((sum, event) => sum + event.spentMicros, 0);
    }

    remember(map, key, value) {
        map.delete(key);
        map.set(key, value);
        if (map.size > MAX_TRACKED_KEYS) map.delete(map.keys().next().value);
    }

    degraded(error, { backoff = true } = {}) {
        if (backoff) this.retryAt = +this.now() + 5000;
        if (+this.now() - this.lastWarning >= 30_000) {
            this.lastWarning = +this.now();
            this.onError(error);
        }
    }

    redis() {
        if (!this.redisClient) {
            if (!this.getRedisUri()) throw Object.assign(new Error('Budget Redis is not configured'), { code: 'BUDGET_REDIS_NOT_CONFIGURED' });
            this.redisClient = this.createRedis(this.getRedisUri());
            this.redisClient.on('error', () => {}); // Commands report errors without logging connection secrets.
        }
        return this.redisClient;
    }

    async readyRedis() {
        const redis = this.redis();
        if (redis.status === 'wait' && !this.redisReady) this.redisReady = redis.connect().finally(() => { this.redisReady = null; });
        if (this.redisReady) await this.redisReady;
        if (redis.status && redis.status !== 'ready') throw Object.assign(new Error('Budget Redis is reconnecting'), { code: 'BUDGET_REDIS_RECONNECTING' });
        return redis;
    }

    async database() {
        if (!this.connection) {
            this.connection = (async () => {
                const client = this.createClient(this.getUri());
                try { await client.connect(); this.client = client; return client.db(); }
                catch (error) { await client.close(); throw error; }
            })().catch(error => { this.connection = null; throw error; });
        }
        return this.connection;
    }

    async policy(apiKeyId, { refresh = false } = {}) {
        const cached = this.policies.get(apiKeyId);
        if (!refresh && cached?.validUntil > +this.now()) {
            if (cached.validUntil - +this.now() < POLICY_REFRESH_AHEAD_MS && !this.loadingPolicies.has(apiKeyId)) {
                this.policy(apiKeyId, { refresh: true }).catch(error => {
                    error.budgetStage = 'policy_refresh';
                    this.degraded(error, { backoff: false });
                });
            }
            return cached;
        }
        if (this.loadingPolicies.has(apiKeyId)) return this.loadingPolicies.get(apiKeyId);
        const promise = (async () => {
            const redis = await this.readyRedis();
            const redisKey = `${this.prefix()}policy:${apiKeyId}`;
            const serialized = await redis.get(redisKey);
            let policy = serialized ? JSON.parse(serialized) : null;
            if (!policy || policy.validUntil <= +this.now() + (refresh ? POLICY_REFRESH_AHEAD_MS : 0)) {
                const db = await this.database();
                const policies = db.collection(LIMITS_COLLECTION);
                policy = await policies.findOne({ _id: apiKeyId });
                if (!policy) {
                    try {
                        await policies.updateOne({ _id: apiKeyId }, { $setOnInsert: { weeklyUsd: this.defaultWeeklyUsd, anchorAt: this.now(), createdAt: this.now() } }, { upsert: true });
                    } catch (error) { if (error.code !== 11000) throw error; }
                    policy = await policies.findOne({ _id: apiKeyId });
                }
                if (!policy.anchorAt) {
                    await policies.updateOne({ _id: apiKeyId, anchorAt: null }, { $set: { anchorAt: this.now() } });
                    policy = await policies.findOne({ _id: apiKeyId });
                }
                policy = { weeklyUsd: policy.weeklyUsd, anchorAt: policy.anchorAt, validUntil: +this.now() + POLICY_TTL_MS };
                await redis.set(redisKey, JSON.stringify(policy), 'PX', POLICY_TTL_MS);
            }
            if (policy.weeklyUsd !== null && (!Number.isFinite(policy.weeklyUsd) || policy.weeklyUsd < 0)) throw Object.assign(new Error('Invalid weekly cost limit'), { code: 'BUDGET_INVALID_LIMIT' });
            if (!Number.isFinite(+new Date(policy.anchorAt))) throw Object.assign(new Error('Invalid budget anchor'), { code: 'BUDGET_INVALID_ANCHOR' });
            this.remember(this.policies, apiKeyId, policy);
            return policy;
        })().finally(() => this.loadingPolicies.delete(apiKeyId));
        this.loadingPolicies.set(apiKeyId, promise);
        return promise;
    }

    async refreshActivePolicies() {
        if (this.closed || this.policyRefreshBatch) return this.policyRefreshBatch;
        const keys = [];
        for (const [key, lastUsedAt] of this.activePolicies) {
            if (+this.now() - lastUsedAt >= POLICY_KEEP_WARM_MS) {
                this.activePolicies.delete(key);
            } else if ((this.policies.get(key)?.validUntil || 0) <= +this.now() + POLICY_REFRESH_AHEAD_MS
                && !this.loadingPolicies.has(key) && keys.length < 16) keys.push(key);
        }
        let next = 0;
        // Bound refresh work per replica while keeping intermittent traffic warm.
        // Normal Redis TTL and synchronous cap checks still apply.
        this.policyRefreshBatch = Promise.all(Array.from({ length: Math.min(2, keys.length) }, async () => {
            while (!this.closed && next < keys.length) {
                const key = keys[next++];
                try { await this.policy(key, { refresh: true }); }
                catch (error) {
                    error.budgetStage = 'policy_refresh';
                    this.degraded(error, { backoff: false });
                }
            }
        })).finally(() => { this.policyRefreshBatch = null; });
        return this.policyRefreshBatch;
    }

    async seed(budget) {
        if (this.seeding.has(budget.periodId)) return this.seeding.get(budget.periodId);
        const promise = (async () => {
            const db = await this.database();
            const periods = db.collection(USAGE_COLLECTION);
            let saved;
            for (let attempt = 0; attempt < 5; attempt++) {
                saved = await periods.findOne({ _id: budget.periodId });
                if (saved?.debitCheckpoint) break;
                // Establish a durable revision before enabling the first debit.
                // Legacy writers may still advance the root snapshot during a
                // slot swap; detect that explicitly if Redis later disappears.
                const initial = { spentMicros: saved?.spentMicros || 0, requests: saved?.requests || 0,
                    fallbackRequests: saved?.fallbackRequests || 0, receipts: [], revision: randomUUID(), generation: null };
                try {
                    const result = await periods.updateOne({ _id: budget.periodId, debitCheckpoint: { $exists: false },
                        requests: saved?.requests ?? { $exists: false } }, {
                        $set: { debitCheckpoint: initial },
                        $setOnInsert: { apiKeyId: budget.apiKeyId, periodStart: budget.start, resetAt: budget.end,
                            spentMicros: initial.spentMicros, requests: initial.requests, fallbackRequests: initial.fallbackRequests,
                            expiresAt: new Date(+new Date(budget.end) + RETENTION_MS) },
                    }, { upsert: true });
                    if (result.matchedCount || result.upsertedCount) { saved = { ...saved, debitCheckpoint: initial }; break; }
                } catch (error) { if (error.code !== 11000) throw error; }
            }
            const checkpoint = saved?.debitCheckpoint;
            if (!checkpoint) throw new Error('Budget checkpoint initialization conflicted');
            if ((saved.spentMicros || 0) > checkpoint.spentMicros || (saved.requests || 0) > checkpoint.requests) {
                throw Object.assign(new Error('Legacy budget snapshot is ahead of debit checkpoint; reconciliation required'),
                    { code: 'BUDGET_LEGACY_CHECKPOINT_AHEAD' });
            }
            const ids = checkpoint.receipts || [];
            const keys = [this.counterKey(budget.periodId), ...ids.map(id => this.receiptKey(budget.periodId, id))];
            return Number(await this.redis().eval(SEED_COUNTER, keys.length, ...keys,
                checkpoint.spentMicros || 0, checkpoint.requests || 0, checkpoint.fallbackRequests || 0,
                +new Date(budget.end) + RETENTION_MS, randomUUID(), checkpoint.revision, ...ids));
        })().finally(() => this.seeding.delete(budget.periodId));
        this.seeding.set(budget.periodId, promise);
        return promise;
    }

    async sharedBudget(apiKeyId, context = {}) {
        context.stage = 'policy';
        const policy = await this.policy(apiKeyId);
        const period = budgetPeriod(policy.anchorAt, this.now());
        const budget = { apiKeyId, periodId: `${apiKeyId}:${period.start.toISOString()}`, ...period, weeklyUsd: policy.weeklyUsd };
        for (const event of this.pendingDebits.values()) {
            if (event.apiKeyId === apiKeyId && event.periodId === null) {
                const admittedPeriod = budgetPeriod(policy.anchorAt, new Date(event.admittedAt));
                this.pendingDebits.set(event._id, { ...event, ...admittedPeriod,
                    periodId: `${apiKeyId}:${admittedPeriod.start.toISOString()}`, weeklyUsd: policy.weeklyUsd });
            }
        }
        context.stage = 'redis_read';
        const pending = [...this.pendingDebits.values()].filter(event => event.periodId === budget.periodId);
        const keys = [this.counterKey(budget.periodId), ...pending.map(event => this.receiptKey(budget.periodId, event._id))];
        let value = pending.length
            ? await this.redis().eval(READ_WITH_PENDING, keys.length, ...keys, ...pending.map(event => event.spentMicros))
            : await this.redis().hget(this.counterKey(budget.periodId), 'spentMicros');
        if (value === null) {
            context.stage = 'counter_restore';
            value = await this.seed(budget);
            // Restored receipts may already include this instance's pending
            // debit (for example after a lost increment reply).
            if (pending.length) value = await this.redis().eval(READ_WITH_PENDING, keys.length, ...keys, ...pending.map(event => event.spentMicros));
            if (value === null) throw new Error('Budget counter repeatedly evicted');
        }
        const shared = Number(Array.isArray(value) ? value[0] : value);
        if (Array.isArray(value)) pending.forEach((event, i) => {
            if (Number(value[i + 2]) === 1) this.pendingDebits.delete(event._id);
        });
        this.remember(this.localSpend, budget.periodId, Math.max(shared, this.localSpend.get(budget.periodId) || 0));
        budget.spentMicros = Math.max(Array.isArray(value) ? Number(value[1]) : shared,
            this.localAllowance(budget.periodId, apiKeyId));
        return budget;
    }

    queueBudgetRefresh(apiKeyId) {
        const state = this.activeBudgets.get(apiKeyId);
        if (this.closed || !state || state.refreshing || state.nextRefreshAt > +this.now() || this.retryAt > +this.now()) return;
        this.budgetRefreshQueue.add(apiKeyId);
        this.scheduleBudgetRefreshes();
    }

    scheduleBudgetRefreshes() {
        if (this.closed || this.budgetRefreshScheduled || !this.budgetRefreshQueue.size || this.budgetRefreshJobs.size >= MAX_BUDGET_REFRESHES) return;
        // Even starting a connection belongs off the request path. The route
        // continues before this callback, including on a completely cold key.
        this.budgetRefreshScheduled = setImmediate(() => {
            this.budgetRefreshScheduled = null;
            while (!this.closed && this.budgetRefreshQueue.size && this.budgetRefreshJobs.size < MAX_BUDGET_REFRESHES) {
                const apiKeyId = this.budgetRefreshQueue.values().next().value;
                this.budgetRefreshQueue.delete(apiKeyId);
                const state = this.activeBudgets.get(apiKeyId);
                if (!state || state.refreshing || this.retryAt > +this.now()) continue;
                state.refreshing = true;
                const context = { stage: 'policy' }, started = Date.now();
                const task = this.sharedBudget(apiKeyId, context).then(() => {
                    this.onEvent({ event: 'weekly_cost_budget_refreshed', elapsedMs: Date.now() - started });
                }).catch(error => {
                    error.budgetStage = context.stage;
                    this.degraded(error);
                }).finally(() => {
                    state.refreshing = false;
                    state.nextRefreshAt = +this.now() + BUDGET_REFRESH_INTERVAL_MS;
                    this.budgetRefreshJobs.delete(task);
                    this.scheduleBudgetRefreshes();
                });
                this.budgetRefreshJobs.add(task);
            }
        });
        this.budgetRefreshScheduled.unref?.();
    }

    refreshActiveBudgets() {
        for (const [apiKeyId, state] of this.activeBudgets) {
            if (+this.now() - state.lastUsedAt >= POLICY_TTL_MS) {
                if (!state.refreshing) this.activeBudgets.delete(apiKeyId);
                this.budgetRefreshQueue.delete(apiKeyId);
            } else this.queueBudgetRefresh(apiKeyId);
        }
    }

    async admit(apiKeyId) {
        if (!apiKeyId || apiKeyId === 'local' || !this.getUri()) return null;
        this.remember(this.activePolicies, apiKeyId, +this.now());
        const now = this.now();
        const state = this.activeBudgets.get(apiKeyId) || { nextRefreshAt: 0, refreshing: false };
        state.lastUsedAt = +now;
        this.remember(this.activeBudgets, apiKeyId, state);
        this.queueBudgetRefresh(apiKeyId);
        // Admission is local and eventually consistent. Keep enforcing known
        // caps and our pending charges while other replicas/policy changes are
        // learned in the background. A cold policy never delays generation.
        const policy = this.policies.get(apiKeyId);
        const period = policy ? budgetPeriod(policy.anchorAt, now) : {};
        const periodId = policy ? `${apiKeyId}:${period.start.toISOString()}` : null;
        const budget = { apiKeyId, periodId, ...period, admittedAt: now, policyKnown: Boolean(policy),
            weeklyUsd: policy ? policy.weeklyUsd : this.defaultWeeklyUsd,
            spentMicros: this.localAllowance(periodId, apiKeyId),
            degraded: !policy || policy.validUntil <= +now || this.retryAt > +now };
        if (budget.weeklyUsd != null && budget.spentMicros >= Math.round(budget.weeklyUsd * 1_000_000)) {
            const error = new Error('Weekly estimated cost limit reached');
            error.code = 'weekly_cost_limit_exceeded';
            error.budget = budget;
            throw error;
        }
        budget.admittedAt ||= this.now();
        return budget;
    }

    async record(req, usage) {
        const budget = req.weeklyCostBudget;
        if (!budget || req.weeklyCostRecorded || usage.cost_usage_estimated) return;
        req.weeklyCostRecorded = true;
        const pricing = modelPricing(usage.model, this.getModels(), usage, this.now());
        const fields = { input_tokens: 'input', output_tokens: 'output', cache_creation_input_tokens: 'cacheWrite', cache_read_input_tokens: 'cacheRead' };
        pricing.fallback ||= Object.entries(fields).some(([field, rate]) => usage[field] > 0 && pricing.missingRates.includes(rate));
        const totalOnly = Object.keys(fields).every(field => usage[field] == null) && usage.total_tokens > 0;
        if (totalOnly) pricing.fallback = true;
        const spentMicros = totalOnly ? Math.ceil(usage.total_tokens * Math.max(...Object.values(pricing.rates))) : estimateCostMicros(usage, pricing.rates);
        usage.estimated_cost_usd = spentMicros / 1_000_000;
        usage.cost_pricing_fallback = pricing.fallback;
        // Routes generate a globally unique Cortex UUID before calling the
        // provider. Hash only that public identity for a filesystem-safe name;
        // neither credentials nor their identifiers belong in a password hash.
        const requestId = req.cortexUsageRequestId || usage.request_id || (req.cortexCostEventId ||= randomUUID());
        const id = createHash('sha256').update(requestId).digest('hex');
        const event = { _id: id, apiKeyId: budget.apiKeyId, periodId: budget.periodId || null,
            start: budget.start || null, end: budget.end || null, weeklyUsd: budget.weeklyUsd,
            admittedAt: budget.admittedAt || this.now(), createdAt: this.now(), spentMicros,
            fallback: Boolean(pricing.fallback), admissionDegraded: Boolean(budget.degraded) };
        if (this.pendingDebits.has(id)) return;
        this.pendingDebits.set(id, event);
        // Do not couple a completion's debit to the earlier admission health.
        // An acknowledged durable insert must precede the shared increment.
        try {
            await this.debits.save(event);
            await this.applyDebit(event);
        } catch (error) {
            error.budgetStage = this.debits.pending.has(id) ? 'debit_persistence' : 'debit_apply';
            this.degraded(error);
        }
    }

    async applyDebit(event) {
        if (this.applyingDebits.has(event._id)) return this.applyingDebits.get(event._id);
        const work = this.applyStoredDebit(event).finally(() => this.applyingDebits.delete(event._id));
        this.applyingDebits.set(event._id, work);
        return work;
    }

    async applyStoredDebit(event) {
        let stored = await this.debits.get(event._id);
        if (!stored || stored.state === 'complete') { this.pendingDebits.delete(event._id); return; }
        if (!stored.periodId) {
            const policy = await this.policy(stored.apiKeyId);
            const period = budgetPeriod(policy.anchorAt, new Date(stored.admittedAt));
            stored = await this.debits.assignPeriod(stored._id, { ...period, weeklyUsd: policy.weeklyUsd,
                periodId: `${stored.apiKeyId}:${period.start.toISOString()}` });
            if (this.pendingDebits.has(stored._id)) this.pendingDebits.set(stored._id, stored);
        }
        const budget = { ...stored, start: new Date(stored.start), end: new Date(stored.end) };
        const redis = await this.readyRedis();
        let generation = await redis.hget(this.counterKey(budget.periodId), 'generation');
        if (!generation) { await this.seed(budget); generation = await redis.hget(this.counterKey(budget.periodId), 'generation'); }
        // Re-read after acquiring the counter generation: a worker holding a
        // stale pending document must not reapply a checkpointed debit after a
        // Redis reset. A reset after this read is rejected by the Lua fence.
        const current = await this.debits.get(stored._id);
        if (!current || current.state === 'complete') { this.pendingDebits.delete(event._id); return; }
        const result = await redis.eval(ADD_COST, 2, this.counterKey(budget.periodId), this.receiptKey(budget.periodId, stored._id),
            stored.spentMicros, stored.fallback ? 1 : 0, stored._id, generation, +budget.end + RETENTION_MS, MAX_CHECKPOINT_RECEIPTS);
        if (Number(result[0]) !== 1) {
            if ((await this.debits.get(stored._id))?.state === 'complete') {
                this.pendingDebits.delete(event._id);
                return;
            }
            throw Object.assign(new Error('Budget debit awaits counter recovery/checkpoint'), { code: 'BUDGET_DEBIT_PENDING' });
        }
        this.pendingDebits.delete(event._id);
        this.remember(this.localSpend, budget.periodId, Math.max(Number(result[1]), this.localSpend.get(budget.periodId) || 0));
        this.remember(this.dirty, budget.periodId, budget);
    }

    async flush({ background = false } = {}) {
        if (this.flushing) return this.flushing;
        this.flushing = (async () => {
            await this.debits.restore();
            const redis = await this.readyRedis();
            for (const event of [...this.pendingDebits.values()].slice(0, 100)) {
                try { await this.applyDebit(event); }
                catch (error) { this.degraded(error); }
            }
            // Each instance drains its local journal, but one shared poller is
            // enough to recover the Mongo queue. Avoid a read fan-out on idle replicas.
            if (background && await redis.set(`${this.prefix()}debit-recovery-lock`, '1', 'PX', RECOVERY_INTERVAL_MS - 500, 'NX') !== 'OK') {
                await this.flushSnapshots();
                return;
            }
            const events = await this.debits.pendingEvents();
            for (const event of events) {
                try { await this.applyDebit(event); }
                catch (error) {
                    this.degraded(error);
                    await this.debits.defer(event._id);
                }
            }
            await this.flushSnapshots();
            if (events.length || this.pendingDebits.size) this.onEvent({ event: 'weekly_cost_recovery',
                examined: events.length, localPending: this.pendingDebits.size, unpersisted: this.debits.pending.size });
        })().finally(() => { this.flushing = null; });
        return this.flushing;
    }

    async flushSnapshots() {
        const entries = [...this.dirty.values()].slice(0, 1000);
        if (!entries.length) return;
        const pipeline = this.redis().pipeline();
        for (const budget of entries) {
            const key = this.counterKey(budget.periodId);
            // One snapshot writer per active period, independent of replica count.
            pipeline.set(`${key}:snapshot-lock`, '1', 'PX', RECOVERY_INTERVAL_MS - 1000, 'NX');
            pipeline.hgetall(key);
        }
        const results = await pipeline.exec();
        const selected = [];
        const operations = [];
        entries.forEach((budget, i) => {
            const [lockError, lock] = results[i * 2];
            const [readError, value] = results[i * 2 + 1];
            if (lockError || readError) throw lockError || readError;
            if (lock !== 'OK' || !value?.spentMicros) return;
            const receipts = Object.keys(value).filter(key => key.startsWith('pending:')).map(key => key.slice(8));
            const checkpoint = { spentMicros: Number(value.spentMicros), requests: Number(value.requests),
                fallbackRequests: Number(value.fallbackRequests), receipts, generation: value.generation, revision: randomUUID() };
            selected.push({ budget, receipts, generation: value.generation, revision: checkpoint.revision, baseRevision: value.baseRevision });
            operations.push({ updateOne: {
                filter: { _id: budget.periodId, 'debitCheckpoint.revision': value.baseRevision },
                update: {
                    $max: { spentMicros: Number(value.spentMicros), requests: Number(value.requests), fallbackRequests: Number(value.fallbackRequests) },
                    // Total and receipts form one atomic checkpoint. On Redis
                    // loss a pending outbox event can only be replayed if it
                    // was not already included in this checkpoint.
                    $set: { snapshotAt: this.now(), debitCheckpoint: checkpoint },
                    $setOnInsert: { apiKeyId: budget.apiKeyId, periodStart: budget.start, resetAt: budget.end, expiresAt: new Date(+budget.end + RETENTION_MS) },
                }, upsert: true,
            } });
        });
        if (operations.length) {
            const db = await this.database();
            let pendingOperations = operations;
            for (let attempt = 0; ; attempt++) {
                try {
                    await db.collection(USAGE_COLLECTION).bulkWrite(pendingOperations, { ordered: false });
                    break;
                } catch (error) {
                    // Cosmos can throttle a synchronized snapshot burst even
                    // when its average RU load is low. These absolute $max
                    // writes are safe to retry after partial bulk success.
                    // Retry only throttling, off the request path; retain dirty
                    // entries for the next interval if the bounded retries fail.
                    const failures = error.writeErrors;
                    // Inspect rejected snapshots below: another Redis generation
                    // can contain a different set of debits, even at the same count.
                    if (error.code === 11000 && (!failures?.length || failures.every(failure => failure.code === 11000))) break;
                    if (error.code !== 16500 || attempt >= 4) throw error;
                    if (Array.isArray(failures) && failures.length) {
                        if (failures.some(failure => failure.code !== 16500 || !Number.isInteger(failure.index) || !pendingOperations[failure.index])) throw error;
                        // Replaying successful upserts can spend the available
                        // RUs again and starve the same trailing operations.
                        pendingOperations = [...new Set(failures.map(failure => failure.index))].map(index => pendingOperations[index]);
                    }
                    const retryAfter = Number(/RetryAfterMs=(\d+)/i.exec(error.message || '')?.[1]) || 0;
                    const delay = Math.min(2000, Math.max(250 * 2 ** attempt, retryAfter));
                    await this.sleep(delay + Math.floor(Math.random() * 100));
                }
            }
            for (const { budget, receipts, generation, revision, baseRevision } of selected) {
                const saved = await db.collection(USAGE_COLLECTION).findOne({ _id: budget.periodId });
                if (saved?.debitCheckpoint?.revision !== revision) {
                    // A checkpoint from another generation won the compare-and-
                    // set. Rebuild only our rejected counter; leave every debit
                    // pending so it can replay against the winning checkpoint.
                    const liveRevision = await this.redis().hget(this.counterKey(budget.periodId), 'baseRevision');
                    if (liveRevision !== saved?.debitCheckpoint?.revision) {
                        await this.redis().eval(INVALIDATE_COUNTER, 1, this.counterKey(budget.periodId), generation);
                    }
                    continue;
                }
                // Keep Redis's durable revision current. A restored older RDB
                // image must not replace Mongo with a different set of debits
                // merely because its request count has caught up again.
                const advanced = await this.redis().eval(ADVANCE_CHECKPOINT, 1, this.counterKey(budget.periodId),
                    generation, baseRevision, revision, ...receipts);
                if (!Number(advanced)) {
                    await this.redis().eval(INVALIDATE_COUNTER, 1, this.counterKey(budget.periodId), generation);
                    continue;
                }
                await this.debits.complete(receipts);
                if (receipts.length) await this.redis().eval(RELEASE_RECEIPTS, 1, this.counterKey(budget.periodId), generation, ...receipts);
                // Receipt keys remain for the period's retention window. An
                // overlapping worker may still hold a pre-completion document.
                if (this.dirty.get(budget.periodId) === budget) this.dirty.delete(budget.periodId);
            }
        }
    }

    async close() {
        this.closed = true;
        clearInterval(this.timer);
        clearImmediate(this.budgetRefreshScheduled);
        this.budgetRefreshQueue.clear();
        await Promise.allSettled(this.budgetRefreshJobs);
        await this.policyRefreshBatch;
        try { await this.flush(); } finally {
            this.redisClient?.disconnect();
            if (this.client) await this.client.close();
            this.connection = null;
        }
    }
}
