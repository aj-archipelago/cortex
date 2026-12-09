import { createHash } from 'node:crypto';
import Redis from 'ioredis';
import { config } from '../config.js';
import { GoogleQuotaCircuit } from './googleSearchQuota.js';

let redis;
const circuits = new Map();
export function getGoogleQuotaCircuit() {
    const env = config.getEnv();
    const key = `cortex:google-quota:v1:${createHash('sha256').update(env.GOOGLE_CSE_KEY || 'unconfigured').digest('hex')}`;
    if (!circuits.has(key)) {
        const connection = config.get('storageConnectionString');
        if (!redis && connection) {
            redis = new Redis(connection, { maxRetriesPerRequest: 1, enableOfflineQueue: false,
                connectTimeout: 2000, commandTimeout: 250, retryStrategy: times => Math.min(times * 500, 5000) });
            redis.on('error', () => {}); // circuit keeps working locally during an outage
        }
        circuits.set(key, new GoogleQuotaCircuit({ redis, key }));
    }
    return circuits.get(key);
}
