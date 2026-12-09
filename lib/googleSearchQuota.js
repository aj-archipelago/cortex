// Google exposes daily quota exhaustion as both 403 and 429 responses.
export function googleQuotaReason(error) {
    if (['AbortError', 'CanceledError'].includes(error?.name) || error?.code === 'ERR_CANCELED') return null;
    const text = [error?.message, error?.responseData, error?.response?.data, error?.data,
        typeof error === 'string' ? error : ''].map(value => typeof value === 'string' ? value : JSON.stringify(value || '')).join(' ');
    if (/Queries per day|DefaultPerDayPerProject|dailyLimitExceeded|daily.{0,30}quota|quota.{0,30}per day/i.test(text)) return 'daily_quota';
    if (/Queries per minute|DefaultPerMinute|rateLimitExceeded|userRateLimitExceeded/i.test(text)) return 'rate_quota';
    if ((error?.status ?? error?.response?.status) === 429 && /quota|rate|RESOURCE_EXHAUSTED/i.test(text)) return 'rate_quota';
    return null;
}

export function nextGoogleQuotaReset(now = Date.now()) {
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles',
        year: 'numeric', month: '2-digit', day: '2-digit', timeZoneName: 'longOffset' });
    const parts = time => Object.fromEntries(formatter.formatToParts(new Date(time)).map(p => [p.type, p.value]));
    const date = parts(now);
    const midnight = Date.UTC(Number(date.year), Number(date.month) - 1, Number(date.day) + 1);
    let result = midnight;
    for (let i = 0; i < 3; i++) {
        const offset = parts(result).timeZoneName.match(/GMT([+-])(\d{2}):(\d{2})/);
        const minutes = offset ? (Number(offset[2]) * 60 + Number(offset[3])) * (offset[1] === '-' ? -1 : 1) : 0;
        result = midnight - minutes * 60_000;
    }
    return result;
}

const OPEN = `local old = redis.call('get', KEYS[1]); if old then local s = cjson.decode(old); if s.retryAt > tonumber(ARGV[2]) then return old end end; redis.call('set', KEYS[1], ARGV[1], 'PX', ARGV[3]); return ARGV[1]`;
const CLOSE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end; return 0`;

// Only quota timestamps are shared. No queries, results or credentials are stored.
export class GoogleQuotaCircuit {
    constructor({ redis, key, now = Date.now, operationTimeoutMs = 250 }) {
        Object.assign(this, { redis, key, now, operationTimeoutMs });
        this.state = null;
        this.probeUntil = 0;
    }

    async command(fn) {
        if (!this.redis || this.redis.status !== 'ready') throw new Error('Quota state store unavailable');
        let timer;
        try {
            return await Promise.race([fn(), new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Quota state store timeout')), this.operationTimeoutMs);
            })]);
        } finally { clearTimeout(timer); }
    }

    async enter() {
        try {
            const raw = await this.command(() => this.redis.get(this.key));
            this.state = raw ? JSON.parse(raw) : null;
        } catch { /* retain the local circuit during a Redis interruption */ }
        const state = this.state;
        if (!state) return { google: true, probe: false };
        if (this.now() < state.retryAt || this.now() < this.probeUntil) return { google: false, state };
        this.probeUntil = this.now() + 30_000;
        try {
            const acquired = await this.command(() => this.redis.set(`${this.key}:probe`, '1', 'PX', 30_000, 'NX'));
            if (acquired !== 'OK') return { google: false, state };
        } catch { /* one probe per process if shared state is unavailable */ }
        return { google: true, probe: true, state };
    }

    async fail(reason, permit) {
        const now = this.now();
        // A quota reset can take a little time to propagate. Retry a recovery
        // probe in a minute instead of declaring the whole new day exhausted.
        const recoveringDailyQuota = permit?.probe && permit.state?.reason === 'daily_quota';
        const retryAt = reason === 'daily_quota' && !recoveringDailyQuota ? nextGoogleQuotaReset(now) : now + 60_000;
        const state = { reason, retryAt };
        if (!this.state || this.state.retryAt <= retryAt) this.state = state;
        try {
            const raw = await this.command(() => this.redis.eval(OPEN, 1, this.key,
                JSON.stringify(state), retryAt, Math.max(3_600_000, retryAt - now + 3_600_000)));
            this.state = JSON.parse(raw);
        } catch { /* the local circuit still prevents repeated quota calls */ }
        return this.state;
    }

    async succeed(permit) {
        if (!permit.probe) return;
        try {
            await this.command(() => this.redis.eval(CLOSE, 1, this.key, JSON.stringify(permit.state)));
        } catch { /* shared probe lease expires; local traffic can recover */ }
        if (this.state?.retryAt === permit.state?.retryAt) this.state = null;
        this.probeUntil = 0;
    }
}

export async function searchWithQuotaFailover({ circuit, google, foundry, checkCancelled = () => {}, onRoute = () => {} }) {
    checkCancelled();
    const permit = await circuit.enter();
    checkCancelled();
    let state = permit.state;
    if (permit.google) {
        try {
            const result = await google(permit);
            await circuit.succeed(permit);
            onRoute({ provider: 'google_cse', recovered: permit.probe });
            return result;
        } catch (error) {
            checkCancelled();
            const reason = googleQuotaReason(error) || (permit.probe &&
                [408, 500, 502, 503, 504].includes(error?.status) ? permit.state.reason : null);
            if (!reason) throw error;
            state = await circuit.fail(reason, permit);
        }
    }
    checkCancelled();
    onRoute({ provider: 'foundry', reason: state.reason, retryAt: state.retryAt });
    return foundry(state);
}
