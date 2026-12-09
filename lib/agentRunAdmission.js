import { randomUUID, createHash } from 'node:crypto';
import { searchPrincipal, searchLimitError } from './searchPolicy.js';
import { getSearchRedis, admissionNamespace } from './searchPolicyRuntime.js';
import { config } from '../config.js';
import logger from './logger.js';
import { bindRequestAdmission } from '../server/requestCancellation.js';
import { publishRequestProgress } from './redisSubscription.js';

const ACQUIRE = `
local clock = redis.call('TIME')
local now = tonumber(clock[1])*1000 + math.floor(tonumber(clock[2])/1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return {0, 5} end
if tonumber(redis.call('GET', KEYS[2]) or '0') >= tonumber(ARGV[3]) then
  return {0, math.max(1, math.ceil(redis.call('PTTL', KEYS[2])/1000))}
end
if redis.call('INCR', KEYS[2]) == 1 then redis.call('PEXPIRE', KEYS[2], 3600000) end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[4]), ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[4])
return {1, 0}
`;

export class AgentRunAdmission {
    constructor({ redis, namespace = 'cortex:agent-admission:v1', concurrent = 6, perHour = 120 }) {
        Object.assign(this, { redis, namespace, concurrent, perHour });
    }
    async acquire(principal, timeoutMs = 1_200_000) {
        const userKey = createHash('sha256').update(principal).digest('hex');
        const key = `{${this.namespace}:${userKey}}`;
        const token = randomUUID();
        let result;
        try {
            if (!this.redis || this.redis.status !== 'ready') throw new Error('unavailable');
            result = await this.redis.eval(ACQUIRE, 2, `${key}:active`, `${key}:hour`, token,
                this.concurrent, this.perHour, timeoutMs + 60_000);
        } catch {
            throw searchLimitError('Agent admission is temporarily unavailable. Please retry shortly.', 'AGENT_ADMISSION_UNAVAILABLE', 5, 503);
        }
        if (!Number(result[0])) throw searchLimitError(`Too many agent runs. Retry in ${result[1]} seconds.`, 'AGENT_RUN_LIMITED', Number(result[1]));
        let released = false;
        return async () => {
            if (released) return;
            released = true;
            try { await this.redis.zrem(`${key}:active`, token); } catch { /* crash-safe lease expires */ }
        };
    }
}

let admission;
export async function admitAgentRun(resolver) {
    admission ||= new AgentRunAdmission({ redis: getSearchRedis(),
        namespace: `${admissionNamespace()}:agent-admission:v1`,
        concurrent: config.get('agentMaxConcurrent'), perHour: config.get('agentMaxStartsPerHour') });
    try { return await admission.acquire(searchPrincipal(resolver), resolver.pathway.timeout * 1000); }
    catch (error) {
        logger.warn(JSON.stringify({ event: 'agent_admission_rejected', requestId: resolver.requestId, code: error.code }));
        throw error;
    }
}

export async function executeAdmittedAgentRun(resolver, args, execute, acquire = admitAgentRun) {
    const release = await acquire(resolver);
    const rootId = resolver.rootRequestId || resolver.requestId;
    const timeoutSeconds = Number(resolver.pathway?.timeout) || 1200;
    const isRootStreamOrAsync = !resolver.rootRequestId && Boolean(args?.async || args?.stream);
    const timeoutMessage = timeoutSeconds >= 60
        ? `Agent run exceeded the ${Math.round(timeoutSeconds / 60)}-minute execution limit and was stopped.`
        : 'Agent run exceeded its maximum execution time and was stopped.';
    const finish = bindRequestAdmission(rootId, release, timeoutSeconds * 1000, undefined, {
        timeoutMessage,
        onTimeout: isRootStreamOrAsync
            ? (timedOutRequestId, message) => {
                logger.warn(JSON.stringify({
                    event: 'agent_run_timed_out',
                    requestId: timedOutRequestId,
                    timeoutSeconds,
                }));
                void publishRequestProgress({
                    requestId: timedOutRequestId,
                    progress: 1,
                    data: JSON.stringify(''),
                    info: JSON.stringify({ timedOut: true }),
                    error: message,
                });
            }
            : undefined,
    });
    try {
        return await execute();
    } catch (error) {
        await finish();
        throw error;
    } finally {
        if (!args.async && !args.stream) await finish();
    }
}
