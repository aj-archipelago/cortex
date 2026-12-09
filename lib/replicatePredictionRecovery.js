import { createHash } from 'node:crypto';
import { fulfillWithTimeout } from './promiser.js';

const retentionSeconds = 60 * 60;
const requestIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const predictionIdPattern = /^[a-z0-9]{1,64}$/;

function receiptKey(subject, requestId) {
    if (!subject || !requestIdPattern.test(requestId)) return null;
    const hash = createHash('sha256').update(JSON.stringify([subject, requestId])).digest('hex');
    return `media:replicate:receipt:${hash}`;
}

export async function rememberPrediction(redis, root, child, predictionId) {
    if (redis?.status !== 'ready' || root?.pathway?.name !== 'media_generate') return;
    if (typeof predictionId !== 'string' || !predictionIdPattern.test(predictionId)) return;
    const subject = child?.storageGrant?.claims?.sub;
    if (!subject || root.storageGrant?.claims?.sub !== subject || root.requestId !== child.rootRequestId) return;
    const key = receiptKey(subject, root.requestId);
    if (key) await fulfillWithTimeout(redis.set(key, predictionId, 'EX', retentionSeconds, 'NX'), 2);
}

export async function readPrediction(redis, subject, requestId, apiKey, fetchPrediction = fetch) {
    const key = receiptKey(subject, requestId);
    if (!key || !apiKey || redis?.status !== 'ready') return null;
    const id = await fulfillWithTimeout(redis.get(key), 2);
    if (!id || !predictionIdPattern.test(id)) return null;
    const response = await fetchPrediction(`https://api.replicate.com/v1/predictions/${id}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404 || response.status === 410) return { status: 'expired' };
    if (!response.ok) throw new Error('Prediction status is temporarily unavailable');
    const { id: returnedId, status, output } = await response.json();
    if (returnedId !== id) return null;
    if (status === 'succeeded') {
        if (!output || (typeof output === 'object' && !Object.keys(output).length)) return { status: 'expired' };
        return { status, output };
    }
    return ['starting', 'processing', 'failed', 'canceled'].includes(status) ? { status } : null;
}
