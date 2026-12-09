import test from 'ava';
import { SearchPolicy, searchPrincipal, takeRunSearchSlot } from '../../../lib/searchPolicy.js';

test('unsigned callers cannot create user allowances with model-controlled parameters', t => {
    t.is(searchPrincipal({ args: { userId: 'attacker', contextId: 'fresh', entityId: 'another' } }), 'service:unsigned');
    t.is(searchPrincipal({ storageGrant: { claims: { sub: 'verified' } }, args: { userId: 'different' } }), 'user:verified');
});

test('the per-run ceiling is reserved before parallel requests leave the process', t => {
    const state = {};
    for (let i = 0; i < 30; i++) takeRunSearchSlot(state);
    t.throws(() => takeRunSearchSlot(state), { code: 'SEARCH_RUN_LIMITED' });
    t.is(state.searchRequests, 30);
});

test('missing and failed shared state fail closed with a short retry delay', async t => {
    for (const redis of [null, { status: 'ready', eval: async () => { throw new Error('connection lost'); } }]) {
        const error = await t.throwsAsync(new SearchPolicy({ redis }).admit('user'), { code: 'SEARCH_ADMISSION_UNAVAILABLE' });
        t.is(error.status, 503);
        t.is(error.retryAfterSeconds, 5);
    }
});
