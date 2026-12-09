import test from 'ava';
import { readPrediction, rememberPrediction } from '../../../lib/replicatePredictionRecovery.js';

const requestId = 'a1f047a6-e047-4b58-8c74-3387d8c53416';
function fixture() {
    const store = new Map();
    const redis = {
        status: 'ready', get: async key => store.get(key),
        set: async (key, id, ex, ttl, nx) => {
            if (ex !== 'EX' || ttl !== 3600 || nx !== 'NX') throw new Error('Unexpected receipt policy');
            if (!store.has(key)) store.set(key, id);
        },
    };
    const storageGrant = { claims: { sub: 'owner' } };
    return { store, redis, root: { storageGrant, requestId, pathway: { name: 'media_generate' } }, child: { storageGrant, rootRequestId: requestId } };
}

test('a replacement process can recover only the original owner’s accepted prediction', async t => {
    const { redis, root, child, store } = fixture();
    await rememberPrediction(redis, root, child, 'paid123');
    await rememberPrediction(redis, root, child, 'duplicate456');
    const url = 'https://example.invalid/result.mp4';
    const provider = async (uri, options) => {
        t.is(uri, 'https://api.replicate.com/v1/predictions/paid123');
        t.is(options.redirect, 'error');
        return Response.json({ id: 'paid123', status: 'succeeded', output: url, input: { prompt: 'private' } });
    };
    t.deepEqual([...store.values()], ['paid123']);
    t.is(await readPrediction(redis, 'someone else', requestId, 'test', provider), null);
    t.is(await readPrediction(redis, null, requestId, 'test', provider), null);
    t.deepEqual(await readPrediction(redis, 'owner', requestId, 'test', provider), { status: 'succeeded', output: url });
    t.deepEqual(await readPrediction(redis, 'owner', requestId, 'test', () => Response.json({ id: 'paid123', status: 'succeeded', output: null })), { status: 'expired' });
});

test('an unrelated or unsigned child cannot attach a receipt to another request', async t => {
    const { redis, root, child, store } = fixture();
    await rememberPrediction(redis, root, { ...child, storageGrant: null }, 'untrusted');
    await rememberPrediction(redis, root, { ...child, rootRequestId: 'other' }, 'untrusted');
    await rememberPrediction(redis, root, child, '../untrusted');
    t.is(store.size, 0);
});
